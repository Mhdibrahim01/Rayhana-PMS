/**
 * نظام ريحانة للوحدات السكنية (Rayhana Suites ERP)
 * Universal Multi-Room Group Reservations (Master Folio) Module
 *
 * Financial Integrity Invariant:
 * - Any customer/guest can book multiple rooms under ONE Master Folio (`reservation_groups.primary_guest_id`).
 * - Every booked room creates a real row in `reservations` linked via `group_id`.
 * - Every lump-sum group payment records ONE master receipt header in `group_payments`
 *   AND atomically allocates exact halala-balanced rows into `payments` (linked via `group_payment_id`).
 * - `payments` remains the single financial source of truth for Shift Audit, Night Audit,
 *   Monthly Revenue, and Room Revenue reports -> ZERO double-counting.
 */

const connection = require('./connection');
const {
  db,
  queryOne,
  queryAll,
  saveToFile,
  roundMoney,
  getLocalDateString,
  getCurrentBusinessDate
} = connection;
const reservations = require('./reservations');

/**
 * Exact integer-halala proportional allocator.
 * Guarantees SUM(allocated) === roundMoney(totalAmount) with zero floating-point drift,
 * and respects per-item `cap` when provided (unless allowUncapped = true).
 */
function distributeAmountAcrossItems(totalAmount, items, { allowUncapped = false } = {}) {
  const targetCents = Math.round(roundMoney(totalAmount) * 100);
  if (targetCents <= 0 || !Array.isArray(items) || items.length === 0) {
    return items.map((item) => ({ ...item, allocated: 0, allocatedCents: 0 }));
  }

  const state = items.map((item, idx) => {
    const capCents = (!allowUncapped && item.cap !== null && item.cap !== undefined)
      ? Math.max(0, Math.round(roundMoney(item.cap) * 100))
      : Number.MAX_SAFE_INTEGER;
    const weight = Math.max(0, Number(item.weight || 0));
    return {
      ...item,
      _idx: idx,
      capCents,
      weight,
      allocatedCents: 0,
      remainder: 0
    };
  });

  if (!allowUncapped) {
    const totalCapCents = state.reduce((sum, s) => sum + s.capCents, 0);
    if (targetCents > totalCapCents) {
      throw new Error('المبلغ الموزع يتجاوز إجمالي الحد المسموح للغرف.');
    }
  }

  let remainingCents = targetCents;

  // Iterative proportional pass (handles items hitting their cap cleanly)
  for (let pass = 0; pass < state.length + 2 && remainingCents > 0; pass++) {
    const eligible = state.filter((s) => s.allocatedCents < s.capCents);
    if (eligible.length === 0) break;

    const totalWeight = eligible.reduce((sum, s) => sum + s.weight, 0);
    const useUniform = totalWeight <= 0;
    const denom = useUniform ? eligible.length : totalWeight;

    let distributedThisPass = 0;
    for (const s of eligible) {
      const w = useUniform ? 1 : s.weight;
      const exactShare = (remainingCents * w) / denom;
      const floorShare = Math.floor(exactShare);
      const spare = s.capCents - s.allocatedCents;
      const give = Math.min(floorShare, spare);
      s.allocatedCents += give;
      s.remainder = give < spare ? (exactShare - floorShare) : -1;
      distributedThisPass += give;
    }
    remainingCents -= distributedThisPass;

    // Distribute leftover cents (< eligible.length) by largest fractional remainder
    if (remainingCents > 0 && distributedThisPass === 0) {
      const candidates = eligible
        .filter((s) => s.allocatedCents < s.capCents)
        .sort((a, b) => (b.remainder - a.remainder) || (a._idx - b._idx));
      for (const s of candidates) {
        if (remainingCents <= 0) break;
        const spare = s.capCents - s.allocatedCents;
        if (spare > 0) {
          s.allocatedCents += 1;
          remainingCents -= 1;
        }
      }
      break;
    }

    if (remainingCents > 0 && remainingCents < eligible.length) {
      const candidates = eligible
        .filter((s) => s.allocatedCents < s.capCents)
        .sort((a, b) => (b.remainder - a.remainder) || (a._idx - b._idx));
      for (const s of candidates) {
        if (remainingCents <= 0) break;
        s.allocatedCents += 1;
        remainingCents -= 1;
      }
    }
  }

  // Final safety pass for uncapped mode (e.g., Open Contract overpayment credit)
  if (remainingCents > 0 && allowUncapped && state.length > 0) {
    state[0].allocatedCents += remainingCents;
    remainingCents = 0;
  }

  return state.map((s) => ({
    ...s,
    allocated: roundMoney(s.allocatedCents / 100)
  }));
}

function generateGroupCode() {
  const year = new Date().getFullYear();
  const countRow = queryOne("SELECT COUNT(*) AS count FROM reservation_groups WHERE group_code LIKE ?", [`GRP-${year}-%`]);
  let seq = (countRow?.count || 0) + 1;
  let code = `GRP-${year}-${String(seq).padStart(4, '0')}`;
  while (queryOne('SELECT id FROM reservation_groups WHERE group_code = ?', [code])) {
    seq += 1;
    code = `GRP-${year}-${String(seq).padStart(4, '0')}`;
  }
  return code;
}

function generateMasterReceiptNumber(groupId) {
  const year = new Date().getFullYear();
  const safeGroupId = parseInt(groupId, 10) || 0;
  const countRow = queryOne('SELECT COUNT(*) AS count FROM group_payments WHERE group_id = ?', [safeGroupId]);
  let subIndex = (countRow?.count || 0) + 1;
  let receiptNo = `GREC-${year}-${String(safeGroupId).padStart(4, '0')}-${String(subIndex).padStart(2, '0')}`;
  while (queryOne('SELECT id FROM group_payments WHERE master_receipt_number = ?', [receiptNo])) {
    subIndex += 1;
    receiptNo = `GREC-${year}-${String(safeGroupId).padStart(4, '0')}-${String(subIndex).padStart(2, '0')}`;
  }
  return receiptNo;
}

function resolvePrimaryGuestRecord(grp) {
  if (!grp) return null;
  if (grp.primary_guest_id) {
    const g = queryOne(
      'SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE id = ?',
      [grp.primary_guest_id]
    );
    if (g) return g;
  }
  const firstChild = queryOne(`
    SELECT g.id, g.name, g.phone, g.id_number, g.nationality, g.is_banned, g.ban_reason
    FROM reservations r
    JOIN guests g ON g.id = r.guest_id
    WHERE r.group_id = ?
    ORDER BY r.id ASC
    LIMIT 1
  `, [grp.id]);
  if (firstChild) return firstChild;

  if (grp.company_id) {
    try {
      const legacyComp = queryOne('SELECT id, name, phone, is_banned, ban_reason FROM companies WHERE id = ?', [grp.company_id]);
      if (legacyComp) {
        return {
          id: null,
          name: legacyComp.name || '',
          phone: legacyComp.phone || '',
          id_number: '',
          nationality: 'سعودي',
          is_banned: legacyComp.is_banned || 0,
          ban_reason: legacyComp.ban_reason || ''
        };
      }
    } catch (_) { /* ignore if companies table absent */ }
  }
  return { id: null, name: '', phone: '', id_number: '', nationality: 'سعودي', is_banned: 0, ban_reason: '' };
}

function resolveOrCreateGuestInTx({ id = null, name = '', phone = '', idNumber = '', nationality = 'سعودي', checkBan = false, overrideBan = false }) {
  const explicitId = id ? parseInt(id, 10) : null;
  const cleanName = String(name || '').trim();
  const cleanPhone = String(phone || '').trim().replace(/[\s\-()]/g, '');
  if (cleanPhone && !/^(?:\+|00)?[0-9]{7,15}$/.test(cleanPhone)) {
    throw new Error('رقم الجوال غير صحيح: يرجى إدخال رقم هاتف صحيح من 7 إلى 15 رقماً (محلي أو دولي).');
  }
  const cleanId = String(idNumber || '').trim();
  if (cleanId && !/^(?:\d{10}|[a-zA-Z0-9]{6,9})$/i.test(cleanId)) {
    throw new Error('رقم الهوية الوطنية أو الإقامة (10 أرقام) أو جواز السفر (6 إلى 9 خانات) غير صحيح.');
  }
  const cleanNat = String(nationality || 'سعودي').trim() || 'سعودي';

  let guest = null;
  if (explicitId && Number.isInteger(explicitId) && explicitId > 0) {
    guest = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE id = ?', [explicitId]);
    if (!guest) {
      throw new Error('العميل المحدد غير موجود في دليل النزلاء.');
    }
  } else {
    if (!cleanName) throw new Error('اسم العميل أو النزيل مطلوب.');
    if (cleanId) {
      guest = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE id_number = ?', [cleanId]);
    }
    if (!guest && cleanPhone) {
      guest = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE phone = ? AND name = ?', [cleanPhone, cleanName]);
    }
    if (!guest && !cleanId && !cleanPhone) {
      guest = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE name = ? AND COALESCE(phone, \'\') = \'\' AND COALESCE(id_number, \'\') = \'\'', [cleanName]);
    }
  }

  if (guest) {
    if (checkBan && Number(guest.is_banned) === 1 && !overrideBan) {
      throw new Error(`هذا العميل (${guest.name}) محظور حالياً (${guest.ban_reason || 'بدون سبب محدد'}). لا يمكن إنشاء حجز جديد له.`);
    }
    const nextPhone = guest.phone || cleanPhone;
    const nextIdNumber = guest.id_number || cleanId;
    const nextNat = cleanNat || guest.nationality || 'سعودي';
    if (nextNat !== guest.nationality || nextPhone !== guest.phone || nextIdNumber !== guest.id_number) {
      db.run('UPDATE guests SET phone = ?, id_number = ?, nationality = ? WHERE id = ?', [nextPhone, nextIdNumber, nextNat, guest.id]);
    }
    return guest.id;
  }

  const stmt = db.prepare('INSERT INTO guests (name, phone, id_number, nationality) VALUES (?, ?, ?, ?)');
  stmt.run([cleanName, cleanPhone, cleanId, cleanNat]);
  stmt.free();
  return Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);
}

function computeEffectiveCheckOutForOverlap(bookingType, checkInDate, checkOutDate) {
  if (bookingType === 'عقد مفتوح' && !checkOutDate) return '9999-12-31';
  if (bookingType === 'استخدام يومي') {
    const [year, month, day] = String(checkInDate).split('-').map(Number);
    return getLocalDateString(new Date(year, month - 1, day + 1));
  }
  return checkOutDate;
}

function assertRoomAvailableForRange(roomRow, bookingType, checkInDate, checkOutDate, todayStr, excludeReservationId = null) {
  if (roomRow.status === 'صيانة' && checkInDate && checkInDate <= todayStr) {
    throw new Error(`الغرفة رقم (${roomRow.room_number}) تحت الصيانة حالياً ولا يمكن تسكين النزيل فيها.`);
  }
  const effectiveNewCheckout = computeEffectiveCheckOutForOverlap(bookingType, checkInDate, checkOutDate);
  const excludeClause = excludeReservationId ? 'AND r.id != ?' : '';
  const params = excludeReservationId
    ? [roomRow.id, excludeReservationId, effectiveNewCheckout, checkInDate]
    : [roomRow.id, effectiveNewCheckout, checkInDate];

  const conflict = queryOne(`
    SELECT r.id, r.check_in_date, r.check_out_date, r.booking_type, g.name AS guest_name
    FROM reservations r
    LEFT JOIN guests g ON r.guest_id = g.id
    WHERE r.room_id = ?
      ${excludeClause}
      AND r.status = 'مؤكد'
      AND r.check_in_date < ?
      AND CASE
        WHEN r.booking_type = 'استخدام يومي' AND r.check_out_date = r.check_in_date
          THEN date(r.check_in_date, '+1 day')
        ELSE COALESCE(NULLIF(r.check_out_date, ''), '9999-12-31')
      END > ?
    LIMIT 1
  `, params);

  if (conflict) {
    const conflictOutStr = conflict.check_out_date || 'مفتوح (غير محدد)';
    throw new Error(
      `الغرفة (${roomRow.room_number}) محجوزة بالفعل في الفترة المحددة: يوجد حجز مؤكد #${conflict.id} (${conflict.guest_name ? `النزيل: ${conflict.guest_name}، ` : ''}من ${conflict.check_in_date} إلى ${conflictOutStr}).`
    );
  }
  return effectiveNewCheckout;
}

function computeRoomStatusAfterBooking(roomId, checkInDate, effectiveNewCheckout, todayStr) {
  const currentRoom = queryOne('SELECT status FROM rooms WHERE id = ?', [roomId]);
  if (!currentRoom) return;

  let assignedRoomStatus = 'متاحة';
  if (checkInDate <= todayStr && (effectiveNewCheckout >= todayStr || !effectiveNewCheckout)) {
    assignedRoomStatus = 'مشغولة';
  } else if (checkInDate > todayStr) {
    assignedRoomStatus = currentRoom.status === 'مشغولة' ? 'مشغولة' : 'محجوزة';
  }

  if (
    currentRoom.status === 'متاحة'
    || currentRoom.status === 'محجوزة'
    || (assignedRoomStatus === 'مشغولة' && currentRoom.status === 'تنظيف')
  ) {
    const roomStmt = db.prepare('UPDATE rooms SET status = ? WHERE id = ?');
    roomStmt.run([assignedRoomStatus, roomId]);
    roomStmt.free();
  }
}

function computeChildPaymentStatus(bookingType, totalPrice, paidAmount, { isCompleted = false } = {}) {
  const total = roundMoney(totalPrice || 0);
  const paid = roundMoney(paidAmount || 0);
  const remaining = roundMoney(total - paid);
  if (bookingType === 'عقد مفتوح') {
    if (remaining < -0.005) return 'رصيد دائن';
    if (Math.abs(remaining) <= 0.005 && (total > 0 || isCompleted)) return 'مدفوع بالكامل';
    return paid > 0 ? 'مدفوع جزئياً' : 'غير مدفوع';
  }
  if (remaining <= 0.005 && (total > 0 || paid > 0 || isCompleted)) return 'مدفوع بالكامل';
  return paid > 0 ? 'مدفوع جزئياً' : 'غير مدفوع';
}

/**
 * Inserts 1 master receipt into `group_payments` AND atomically distributes exact
 * child rows into `payments` (linked via `group_payment_id`) inside an active TX.
 */
function recordMasterGroupPaymentInTx({
  groupId,
  groupCode,
  amount,
  paymentMethod = 'نقداً',
  paymentType = 'balance_payment',
  userId = null,
  notes = '',
  childTargets,
  bookingType = 'عادي',
  cycleId = null
}) {
  const payAmount = roundMoney(amount);
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new Error('مبلغ الدفعة يجب أن يكون موجباً وأكبر من الصفر.');
  }

  const isOpenContract = bookingType === 'عقد مفتوح';
  const allocations = distributeAmountAcrossItems(
    payAmount,
    childTargets.map((child) => ({
      reservationId: child.id,
      roomNumber: child.room_number,
      bookingType: child.booking_type || bookingType,
      currentPaid: roundMoney(child.currentPaid || 0),
      effectiveTotal: roundMoney(child.effectiveTotal || 0),
      weight: Math.max(0, roundMoney((child.effectiveTotal || 0) - (child.currentPaid || 0))),
      cap: isOpenContract ? null : Math.max(0, roundMoney((child.effectiveTotal || 0) - (child.currentPaid || 0))),
      monthlyPeriodIds: child.monthlyPeriodIds || null,
      checkInDate: child.check_in_date || null,
      checkOutDate: child.check_out_date || null
    })),
    { allowUncapped: isOpenContract }
  );

  const masterReceiptNumber = generateMasterReceiptNumber(groupId);
  const method = paymentMethod || 'نقداً';
  const cleanNotes = String(notes || '').trim() || `دفعة حجز متعدد الغرف (${groupCode})`;

  const masterStmt = db.prepare(`
    INSERT INTO group_payments (
      master_receipt_number, group_id, cycle_id, amount, payment_method, payment_type,
      payment_date, user_id, notes
    ) VALUES (?, ?, ?, ?, ?, ?, datetime('now', 'localtime'), ?, ?)
  `);
  masterStmt.run([
    masterReceiptNumber,
    groupId,
    cycleId ? parseInt(cycleId, 10) : null,
    payAmount,
    method,
    paymentType,
    userId ? parseInt(userId, 10) : null,
    cleanNotes
  ]);
  masterStmt.free();

  const groupPaymentId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);
  const childReceipts = [];

  for (const alloc of allocations) {
    if (alloc.allocated <= 0) continue;

    const receiptNumber = reservations.generateReceiptNumber(alloc.reservationId);
    const isMonthly = alloc.bookingType === 'حجز شهري';
    const payStmt = db.prepare(`
      INSERT INTO payments (
        receipt_number, reservation_id, group_payment_id, amount, payment_method,
        payment_type, payment_date, user_id, notes, period_start_date, period_end_date
      ) VALUES (?, ?, ?, ?, ?, ?, datetime('now', 'localtime'), ?, ?, ?, ?)
    `);
    payStmt.run([
      receiptNumber,
      alloc.reservationId,
      groupPaymentId,
      alloc.allocated,
      method,
      paymentType,
      userId ? parseInt(userId, 10) : null,
      `${cleanNotes} [${masterReceiptNumber}]`,
      isMonthly ? (alloc.checkInDate || null) : null,
      isMonthly ? (alloc.checkOutDate || null) : null
    ]);
    payStmt.free();

    const childPaymentId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

    if (isMonthly) {
      let periodIds = alloc.monthlyPeriodIds;
      if (!Array.isArray(periodIds) || periodIds.length === 0) {
        const periods = reservations.getMonthlyBillingPeriods(alloc.reservationId);
        periodIds = periods.filter((p) => p.remaining > 0.005).map((p) => p.id);
        if (periodIds.length === 0 && periods.length > 0) {
          periodIds = [periods[periods.length - 1].id];
        }
      }
      if (periodIds.length > 0) {
        reservations.insertMonthlyPaymentAllocations(childPaymentId, alloc.allocated, periodIds, alloc.reservationId);
      }
    }

    const newPaid = roundMoney(alloc.currentPaid + alloc.allocated);
    const newPayStatus = computeChildPaymentStatus(alloc.bookingType, alloc.effectiveTotal, newPaid);
    const shouldRaiseTotal = alloc.bookingType !== 'عقد مفتوح' && alloc.bookingType !== 'حجز شهري' && alloc.effectiveTotal > 0;
    const updStmt = db.prepare(`
      UPDATE reservations
      SET paid_amount = ?,
          total_price = CASE WHEN ? = 1 AND ? > total_price THEN ? ELSE total_price END,
          payment_status = ?,
          payment_method = CASE WHEN paid_amount = 0 OR payment_method IS NULL OR payment_method = '' THEN ? ELSE payment_method END
      WHERE id = ?
    `);
    updStmt.run([newPaid, shouldRaiseTotal ? 1 : 0, newPaid, newPaid, newPayStatus, method, alloc.reservationId]);
    updStmt.free();

    childReceipts.push({
      reservationId: alloc.reservationId,
      roomNumber: alloc.roomNumber,
      receiptNumber,
      amount: alloc.allocated,
      newPaidAmount: newPaid,
      paymentStatus: newPayStatus
    });
  }

  return {
    groupPaymentId,
    masterReceiptNumber,
    amount: payAmount,
    paymentMethod: method,
    childReceipts
  };
}

/**
 * Create a universal multi-room group reservation atomically for ANY customer/guest.
 * All selected rooms are validated up front; any single failure rolls back the entire group.
 */
function createGroupReservation({
  primaryGuest = null,
  guestId = null,
  guestName = '',
  guestPhone = '',
  guestIdNumber = '',
  guestNationality = 'سعودي',
  bookingType = 'عادي',
  checkInDate,
  checkOutDate = null,
  monthsCount = 1,
  rooms: roomSpecs = [],
  sharedGuest = null,
  groupDiscountAmount = 0,
  groupDiscountReason = '',
  paidAmount = 0,
  depositAmount = 0,
  paymentMethod = 'نقداً',
  notes = '',
  userId = null,
  overrideBan = false
} = {}) {
  const normBookingType = String(bookingType || 'عادي').trim() || 'عادي';
  const validTypes = new Set(['عادي', 'استخدام يومي', 'حجز شهري', 'عقد مفتوح']);
  if (!validTypes.has(normBookingType)) {
    throw new Error('نوع الحجز غير مدعوم للحجوزات متعددة الغرف.');
  }

  if (!Array.isArray(roomSpecs) || roomSpecs.length === 0) {
    throw new Error('يرجى اختيار غرفة واحدة على الأقل للحجز متعدد الغرف.');
  }

  const seenRoomIds = new Set();
  for (const spec of roomSpecs) {
    const rid = parseInt(spec?.roomId ?? spec?.id, 10);
    if (!Number.isInteger(rid) || rid <= 0) {
      throw new Error('إحدى الغرف المختارة غير صالحة.');
    }
    if (seenRoomIds.has(rid)) {
      throw new Error('لا يمكن تكرار نفس الغرفة مرتين في نفس الحجز.');
    }
    seenRoomIds.add(rid);
  }

  const normGroupDiscount = Math.max(0, roundMoney(groupDiscountAmount || 0));
  const normGroupDiscountReason = String(groupDiscountReason || '').trim();
  if (normGroupDiscount > 0 && !normGroupDiscountReason) {
    throw new Error('يرجى إدخال سبب خصم المجموعة.');
  }

  const initialPaid = roundMoney(paidAmount || 0);
  const initialDeposit = roundMoney(depositAmount || 0);
  if (!Number.isFinite(initialPaid) || initialPaid < 0) {
    throw new Error('المبلغ المدفوع لا يمكن أن يكون سالباً.');
  }
  if (!Number.isFinite(initialDeposit) || initialDeposit < 0) {
    throw new Error('مبلغ التأمين لا يمكن أن يكون سالباً.');
  }

  // Resolve primary guest (owner of the multi-room master folio)
  const rawPrimary = primaryGuest && typeof primaryGuest === 'object'
    ? primaryGuest
    : {
      id: guestId || sharedGuest?.id || null,
      name: guestName || sharedGuest?.name || '',
      phone: guestPhone || sharedGuest?.phone || '',
      idNumber: guestIdNumber || sharedGuest?.idNumber || '',
      nationality: guestNationality || sharedGuest?.nationality || 'سعودي'
    };

  let existingPrimary = null;
  if (rawPrimary.id) {
    existingPrimary = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE id = ?', [parseInt(rawPrimary.id, 10)]);
    if (!existingPrimary) {
      throw new Error('العميل المحدد غير موجود في دليل النزلاء.');
    }
  } else {
    const cleanPrimaryName = String(rawPrimary.name || '').trim();
    const cleanPrimaryPhone = String(rawPrimary.phone || '').trim().replace(/[\s\-()]/g, '');
    const cleanPrimaryId = String(rawPrimary.idNumber || '').trim();
    if (!cleanPrimaryName) {
      throw new Error('يرجى إدخال اسم العميل (صاحب الحجز).');
    }
    if (cleanPrimaryPhone && !/^(?:\+|00)?[0-9]{7,15}$/.test(cleanPrimaryPhone)) {
      throw new Error('رقم الجوال غير صحيح: يرجى إدخال رقم هاتف صحيح من 7 إلى 15 رقماً (محلي أو دولي).');
    }
    if (cleanPrimaryId && !/^(?:\d{10}|[a-zA-Z0-9]{6,9})$/i.test(cleanPrimaryId)) {
      throw new Error('رقم الهوية الوطنية أو الإقامة (10 أرقام) أو جواز السفر (6 إلى 9 خانات) غير صحيح.');
    }
    if (cleanPrimaryId) {
      existingPrimary = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE id_number = ?', [cleanPrimaryId]);
    }
    if (!existingPrimary && cleanPrimaryPhone) {
      existingPrimary = queryOne('SELECT id, name, phone, id_number, nationality, is_banned, ban_reason FROM guests WHERE phone = ? AND name = ?', [cleanPrimaryPhone, cleanPrimaryName]);
    }
  }

  if (existingPrimary && Number(existingPrimary.is_banned) === 1 && !overrideBan) {
    throw new Error(`هذا العميل (${existingPrimary.name}) محظور حالياً (${existingPrimary.ban_reason || 'بدون سبب محدد'}). لا يمكن إنشاء حجز جديد له.`);
  }

  const primaryProfile = {
    id: existingPrimary ? existingPrimary.id : null,
    name: String(rawPrimary.name || existingPrimary?.name || '').trim(),
    phone: String(rawPrimary.phone !== undefined && rawPrimary.phone !== '' ? rawPrimary.phone : (existingPrimary?.phone || '')).trim(),
    idNumber: String(rawPrimary.idNumber !== undefined && rawPrimary.idNumber !== '' ? rawPrimary.idNumber : (existingPrimary?.id_number || '')).trim(),
    nationality: String(rawPrimary.nationality || existingPrimary?.nationality || 'سعودي').trim() || 'سعودي'
  };
  if (!primaryProfile.name) {
    throw new Error('يرجى إدخال اسم العميل (صاحب الحجز).');
  }

  const todayStr = getCurrentBusinessDate();
  const method = paymentMethod || 'نقداً';

  // Pre-compute and validate every room plan before opening write operations
  const preparedRooms = [];
  let minCheckIn = null;
  let maxCheckOut = null;

  for (const spec of roomSpecs) {
    const rid = parseInt(spec.roomId ?? spec.id, 10);
    const roomRow = queryOne('SELECT id, room_number, type, status, price_per_night, monthly_price FROM rooms WHERE id = ?', [rid]);
    if (!roomRow) {
      throw new Error(`الغرفة المحددة (#${rid}) غير موجودة.`);
    }

    const rCheckIn = String(spec.checkInDate || checkInDate || '').trim();
    let rCheckOut = String(spec.checkOutDate !== undefined && spec.checkOutDate !== null ? spec.checkOutDate : (checkOutDate || '')).trim();
    if (!rCheckIn) {
      throw new Error(`تاريخ الوصول مطلوب للغرفة (${roomRow.room_number}).`);
    }

    let stayMonths = 1;
    let nightlyRate = null;
    let monthlyRateSnapshot = null;
    let grossAmount = 0;

    if (normBookingType === 'عقد مفتوح') {
      if (rCheckOut && rCheckOut <= rCheckIn) {
        throw new Error(`تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول للغرفة (${roomRow.room_number}).`);
      }
      nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== null && spec.customNightlyPrice !== ''
        ? roundMoney(spec.customNightlyPrice)
        : roundMoney(roomRow.price_per_night || 0);
      if (nightlyRate < 0) throw new Error(`سعر الليلة غير صالح للغرفة (${roomRow.room_number}).`);
      grossAmount = spec.totalPrice !== undefined && spec.totalPrice !== null && spec.totalPrice !== ''
        ? roundMoney(spec.totalPrice)
        : 0;
    } else if (normBookingType === 'حجز شهري') {
      const roomMonthly = Number(roomRow.monthly_price);
      const customMonthly = spec.monthlyPrice !== undefined && spec.monthlyPrice !== null && spec.monthlyPrice !== ''
        ? roundMoney(spec.monthlyPrice)
        : null;
      const effectiveMonthly = customMonthly !== null ? customMonthly : roomMonthly;
      if (!Number.isFinite(effectiveMonthly) || effectiveMonthly <= 0) {
        throw new Error(`لم يتم تحديد السعر الشهري للغرفة (${roomRow.room_number}). يرجى ضبط السعر الشهري للغرفة أو إدخال سعر مخصص.`);
      }
      monthlyRateSnapshot = roundMoney(effectiveMonthly);
      stayMonths = Math.max(1, parseInt(spec.monthsCount ?? monthsCount, 10) || 1);
      if (!rCheckOut) {
        rCheckOut = reservations.getCalendarMonthCheckOut(rCheckIn, stayMonths);
      } else if (rCheckOut <= rCheckIn) {
        throw new Error(`تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول للغرفة (${roomRow.room_number}).`);
      }
      grossAmount = roundMoney(monthlyRateSnapshot * stayMonths);
    } else if (normBookingType === 'استخدام يومي') {
      rCheckOut = rCheckIn;
      nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== null && spec.customNightlyPrice !== ''
        ? roundMoney(spec.customNightlyPrice)
        : roundMoney(roomRow.price_per_night || 0);
      if (nightlyRate <= 0) throw new Error(`سعر الاستخدام اليومي للغرفة (${roomRow.room_number}) يجب أن يكون أكبر من الصفر.`);
      grossAmount = nightlyRate;
    } else {
      // Standard daily ('عادي')
      if (!rCheckOut) {
        throw new Error(`تاريخ المغادرة مطلوب للغرفة (${roomRow.room_number}).`);
      }
      if (rCheckOut <= rCheckIn) {
        throw new Error(`تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول للغرفة (${roomRow.room_number}).`);
      }
      const nights = Math.max(1, reservations.countNights(rCheckIn, rCheckOut));
      nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== null && spec.customNightlyPrice !== ''
        ? roundMoney(spec.customNightlyPrice)
        : roundMoney(roomRow.price_per_night || 0);
      if (nightlyRate < 0) throw new Error(`سعر الليلة غير صالح للغرفة (${roomRow.room_number}).`);
      grossAmount = roundMoney(nights * nightlyRate);
    }

    const roomOwnDiscount = Math.max(0, roundMoney(spec.discountAmount || 0));
    if (roomOwnDiscount > grossAmount + 0.005) {
      throw new Error(`الخصم على الغرفة (${roomRow.room_number}) يتجاوز قيمتها الإجمالية.`);
    }

    if (!minCheckIn || rCheckIn < minCheckIn) minCheckIn = rCheckIn;
    if (rCheckOut && (!maxCheckOut || rCheckOut > maxCheckOut)) maxCheckOut = rCheckOut;

    const specGuestName = String(spec.guestName || '').trim();
    const specGuestId = String(spec.guestIdNumber || '').trim();
    const hasCustomOccupant = Boolean(
      (specGuestName && specGuestName !== primaryProfile.name)
      || (specGuestId && specGuestId !== primaryProfile.idNumber)
    );
    const occupant = {
      isPrimary: !hasCustomOccupant,
      name: specGuestName || primaryProfile.name,
      phone: String(spec.guestPhone !== undefined && spec.guestPhone !== '' ? spec.guestPhone : primaryProfile.phone).trim(),
      idNumber: specGuestId || (hasCustomOccupant ? '' : primaryProfile.idNumber),
      nationality: String(spec.guestNationality || primaryProfile.nationality || 'سعودي').trim() || 'سعودي'
    };

    preparedRooms.push({
      roomRow,
      checkInDate: rCheckIn,
      checkOutDate: rCheckOut,
      stayMonths,
      nightlyRate,
      monthlyRateSnapshot,
      grossAmount,
      roomOwnDiscount,
      roomOwnDiscountReason: String(spec.discountReason || '').trim(),
      afterRoomDiscount: roundMoney(grossAmount - roomOwnDiscount),
      occupant,
      companions: Array.isArray(spec.companions) ? spec.companions : []
    });
  }

  // Distribute group-level discount proportionally across rooms with exact halala rounding
  const totalAfterRoomDiscounts = roundMoney(preparedRooms.reduce((sum, r) => sum + r.afterRoomDiscount, 0));
  if (normGroupDiscount > totalAfterRoomDiscounts + 0.005) {
    throw new Error(`خصم المجموعة (${normGroupDiscount} ريال) يتجاوز إجمالي قيمة الغرف (${totalAfterRoomDiscounts} ريال).`);
  }

  const discountAllocs = normGroupDiscount > 0
    ? distributeAmountAcrossItems(
      normGroupDiscount,
      preparedRooms.map((r, i) => ({ idx: i, weight: r.afterRoomDiscount, cap: r.afterRoomDiscount }))
    )
    : preparedRooms.map((_, i) => ({ idx: i, allocated: 0 }));

  let groupGrandTotal = 0;
  for (let i = 0; i < preparedRooms.length; i++) {
    const groupDiscShare = discountAllocs[i].allocated;
    preparedRooms[i].totalDiscount = roundMoney(preparedRooms[i].roomOwnDiscount + groupDiscShare);
    preparedRooms[i].discountReason = [preparedRooms[i].roomOwnDiscountReason, groupDiscShare > 0 ? normGroupDiscountReason : '']
      .filter(Boolean)
      .join(' / ');
    preparedRooms[i].netTotal = Math.max(0, roundMoney(preparedRooms[i].grossAmount - preparedRooms[i].totalDiscount));
    groupGrandTotal = roundMoney(groupGrandTotal + preparedRooms[i].netTotal);
  }

  if (normBookingType !== 'عقد مفتوح' && roundMoney(initialPaid - groupGrandTotal) > 0.005) {
    throw new Error(`المبلغ المدفوع (${initialPaid} ريال) لا يمكن أن يتجاوز إجمالي الحجز متعدد الغرف (${groupGrandTotal} ريال).`);
  }

  // Execute everything in ONE atomic SQLite transaction
  db.run('BEGIN TRANSACTION;');
  try {
    // 1. Validate availability & date collisions for ALL rooms inside the transaction
    for (const item of preparedRooms) {
      item.effectiveNewCheckout = assertRoomAvailableForRange(
        item.roomRow,
        normBookingType,
        item.checkInDate,
        item.checkOutDate,
        todayStr
      );
    }

    // 1b. Resolve or create primary guest inside the transaction
    const primaryGuestId = resolveOrCreateGuestInTx({
      id: primaryProfile.id,
      name: primaryProfile.name,
      phone: primaryProfile.phone,
      idNumber: primaryProfile.idNumber,
      nationality: primaryProfile.nationality,
      checkBan: true,
      overrideBan
    });

    // 2. Insert reservation_groups master row
    const groupCode = generateGroupCode();
    const grpStmt = db.prepare(`
      INSERT INTO reservation_groups (
        group_code, primary_guest_id, company_id, booking_type, check_in_date, check_out_date,
        group_discount_amount, group_discount_reason, status, notes,
        created_business_date, user_id
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'مؤكد', ?, ?, ?)
    `);
    grpStmt.run([
      groupCode,
      primaryGuestId,
      normBookingType,
      minCheckIn,
      maxCheckOut || '',
      normGroupDiscount,
      normGroupDiscountReason || null,
      String(notes || '').trim() || null,
      todayStr,
      userId ? parseInt(userId, 10) : null
    ]);
    grpStmt.free();
    const groupId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

    // 3. Insert all N child reservation rows
    const createdChildren = [];
    for (const item of preparedRooms) {
      const roomGuestId = item.occupant.isPrimary
        ? primaryGuestId
        : resolveOrCreateGuestInTx({
          ...item.occupant,
          checkBan: true,
          overrideBan
        });
      const isCustomNightly = normBookingType !== 'حجز شهري'
        && item.nightlyRate !== null
        && Math.abs(item.nightlyRate - roundMoney(item.roomRow.price_per_night || 0)) > 0.005;

      const resStmt = db.prepare(`
        INSERT INTO reservations (
          guest_id, room_id, group_id, company_id,
          check_in_date, check_out_date,
          total_price, paid_amount, deposit_amount, payment_method, payment_status, status,
          booking_type, custom_nightly_price, monthly_rate_snapshot, monthly_extension_amount,
          monthly_months_count, discount_amount, discount_reason,
          is_early_checkin, actual_check_in_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, 0, 0, ?, 'غير مدفوع', 'مؤكد', ?, ?, ?, 0, ?, ?, ?, 0, NULL)
      `);
      resStmt.run([
        roomGuestId,
        item.roomRow.id,
        groupId,
        item.checkInDate,
        item.checkOutDate || '',
        item.netTotal,
        method,
        normBookingType,
        isCustomNightly ? item.nightlyRate : (normBookingType === 'حجز شهري' ? null : item.nightlyRate),
        item.monthlyRateSnapshot,
        normBookingType === 'حجز شهري' ? item.stayMonths : 1,
        item.totalDiscount,
        item.discountReason || ''
      ]);
      resStmt.free();

      const newResId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

      let monthlyPeriodIds = [];
      if (normBookingType === 'حجز شهري') {
        const discountPerMonth = roundMoney(item.totalDiscount / item.stayMonths);
        monthlyPeriodIds = reservations.createInitialMonthlyPeriods({
          reservationId: newResId,
          startDate: item.checkInDate,
          endDate: item.checkOutDate,
          months: item.stayMonths,
          monthlyRate: item.monthlyRateSnapshot,
          discountPerMonth
        });
        if (item.totalDiscount > 0 && typeof reservations.syncMonthlyStayPeriodAmounts === 'function') {
          reservations.syncMonthlyStayPeriodAmounts(newResId, item.netTotal, item.totalDiscount);
        }
      }

      if (item.companions.length > 0) {
        const compStmt = db.prepare(`
          INSERT INTO reservation_companions (reservation_id, name, id_number, nationality, relationship, phone)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const comp of item.companions) {
          if (comp && comp.name && String(comp.name).trim()) {
            compStmt.run([
              newResId,
              String(comp.name).trim(),
              String(comp.id_number || '').trim(),
              String(comp.nationality || 'سعودي').trim() || 'سعودي',
              String(comp.relationship || '').trim(),
              String(comp.phone || '').trim()
            ]);
          }
        }
        compStmt.free();
      }

      computeRoomStatusAfterBooking(item.roomRow.id, item.checkInDate, item.effectiveNewCheckout, todayStr);

      createdChildren.push({
        id: newResId,
        room_id: item.roomRow.id,
        room_number: item.roomRow.room_number,
        booking_type: normBookingType,
        check_in_date: item.checkInDate,
        check_out_date: item.checkOutDate,
        effectiveTotal: item.netTotal,
        currentPaid: 0,
        monthlyPeriodIds
      });
    }

    // 3b. Record ONE initial billing cycle in group_billing_cycles
    // (e.g., 3 months booked together = 1 single cycle/receipt; 1 month = 1 cycle, extensions add separate cycles)
    const initialMonthsCount = normBookingType === 'حجز شهري'
      ? Math.max(1, preparedRooms[0]?.stayMonths || parseInt(monthsCount, 10) || 1)
      : 1;
    const initialCycleTitle = normBookingType === 'حجز شهري'
      ? (initialMonthsCount === 1 ? 'الشهر 1' : (initialMonthsCount === 2 ? 'إقامة شهرين' : `إقامة ${initialMonthsCount} أشهر`))
      : 'الفترة الأساسية';
    const initialGrossTotal = roundMoney(preparedRooms.reduce((sum, item) => sum + item.grossAmount, 0));
    const initialDiscountTotal = roundMoney(preparedRooms.reduce((sum, item) => sum + item.totalDiscount, 0));
    const initialRoomsSnapshot = preparedRooms.map((item, idx) => ({
      reservationId: createdChildren[idx].id,
      roomNumber: item.roomRow.room_number,
      roomType: item.roomRow.type,
      guestName: item.occupant.name,
      rate: normBookingType === 'حجز شهري' ? item.monthlyRateSnapshot : item.nightlyRate,
      monthsCount: item.stayMonths,
      nights: normBookingType === 'استخدام يومي' ? 1 : (item.checkOutDate ? Math.max(1, reservations.countNights(item.checkInDate, item.checkOutDate)) : 1),
      checkInDate: item.checkInDate,
      checkOutDate: item.checkOutDate || '',
      grossAmount: item.grossAmount,
      discountAmount: item.totalDiscount,
      netAmount: item.netTotal
    }));
    const cycleStmt = db.prepare(`
      INSERT INTO group_billing_cycles (
        group_id, cycle_index, cycle_kind, title, start_date, end_date,
        months_count, gross_amount, discount_amount, net_amount, rooms_snapshot_json
      ) VALUES (?, 1, 'initial', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    cycleStmt.run([
      groupId,
      initialCycleTitle,
      minCheckIn,
      maxCheckOut || '',
      initialMonthsCount,
      initialGrossTotal,
      initialDiscountTotal,
      groupGrandTotal,
      JSON.stringify(initialRoomsSnapshot)
    ]);
    cycleStmt.free();
    const initialCycleId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

    // 4. Record lump-sum initial payment if provided (1 master receipt + exact child allocations)
    let masterPayment = null;
    if (initialPaid > 0) {
      masterPayment = recordMasterGroupPaymentInTx({
        groupId,
        groupCode,
        amount: initialPaid,
        paymentMethod: method,
        paymentType: 'advance_payment',
        userId,
        notes: `دفعة مبدئية لحجز متعدد الغرف — ${primaryProfile.name} (${groupCode})`,
        childTargets: createdChildren,
        bookingType: normBookingType,
        cycleId: initialCycleId
      });
    }

    // 5. Record lump-sum security deposit proportionally across child rooms (exact halala rounding)
    if (initialDeposit > 0) {
      const depositAllocs = distributeAmountAcrossItems(
        initialDeposit,
        createdChildren.map((c) => ({ id: c.id, weight: Math.max(1, c.effectiveTotal || 1) })),
        { allowUncapped: true }
      );
      for (const alloc of depositAllocs) {
        if (alloc.allocated > 0) {
          reservations.recordDepositMovement({
            reservationId: alloc.id,
            type: 'collected',
            amount: alloc.allocated,
            paymentMethod: method,
            userId,
            groupId,
            reason: `استلام تأمين لحجز متعدد الغرف — ${primaryProfile.name} (${groupCode})`
          });
        }
      }
    }

    db.run('COMMIT;');
    saveToFile();

    return {
      success: true,
      groupId,
      groupCode,
      primaryGuestId,
      guestName: primaryProfile.name,
      reservationIds: createdChildren.map((c) => c.id),
      roomsCount: createdChildren.length,
      grandTotal: groupGrandTotal,
      paidAmount: initialPaid,
      depositAmount: initialDeposit,
      remainingBalance: roundMoney(Math.max(0, groupGrandTotal - initialPaid)),
      masterReceiptNumber: masterPayment ? masterPayment.masterReceiptNumber : null
    };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

/**
 * Attach one or more additional rooms to an existing active corporate group.
 */
function addRoomsToGroup(groupId, roomsToAdd = [], { sharedGuest = null, userId = null } = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const grp = queryOne('SELECT * FROM reservation_groups WHERE id = ?', [gid]);
  if (!grp) throw new Error('حجز المجموعة غير موجود.');
  if (grp.status !== 'مؤكد') {
    throw new Error('لا يمكن إضافة غرف لمجموعة مكتملة أو ملغاة.');
  }
  if (!Array.isArray(roomsToAdd) || roomsToAdd.length === 0) {
    throw new Error('يرجى تحديد غرفة واحدة على الأقل لإضافتها للمجموعة.');
  }

  const primaryGuest = resolvePrimaryGuestRecord(grp);
  const todayStr = getCurrentBusinessDate();

  db.run('BEGIN TRANSACTION;');
  try {
    const addedIds = [];
    const addedRoomsSnapshot = [];
    let addedTotalCost = 0;
    let addedMinIn = null;
    let addedMaxOut = null;
    for (const spec of roomsToAdd) {
      const rid = parseInt(spec.roomId ?? spec.id, 10);
      const roomRow = queryOne('SELECT id, room_number, type, status, price_per_night, monthly_price FROM rooms WHERE id = ?', [rid]);
      if (!roomRow) throw new Error(`الغرفة المحددة (#${rid}) غير موجودة.`);

      const rCheckIn = String(spec.checkInDate || grp.check_in_date || todayStr).trim();
      let rCheckOut = String(spec.checkOutDate !== undefined && spec.checkOutDate !== null ? spec.checkOutDate : (grp.check_out_date || '')).trim();
      const normType = grp.booking_type || 'عادي';
      let stayMonths = 1;
      let nightlyRate = null;
      let monthlyRateSnapshot = null;
      let total = 0;

      if (normType === 'حجز شهري') {
        const effMonthly = spec.monthlyPrice ? roundMoney(spec.monthlyPrice) : roundMoney(roomRow.monthly_price || 0);
        if (effMonthly <= 0) throw new Error(`لم يتم تحديد السعر الشهري للغرفة (${roomRow.room_number}).`);
        monthlyRateSnapshot = effMonthly;
        stayMonths = Math.max(1, parseInt(spec.monthsCount, 10) || 1);
        if (!rCheckOut) rCheckOut = reservations.getCalendarMonthCheckOut(rCheckIn, stayMonths);
        total = roundMoney(effMonthly * stayMonths);
      } else if (normType === 'استخدام يومي') {
        rCheckOut = rCheckIn;
        nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== '' ? roundMoney(spec.customNightlyPrice) : roundMoney(roomRow.price_per_night || 0);
        total = nightlyRate;
      } else if (normType === 'عقد مفتوح') {
        nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== '' ? roundMoney(spec.customNightlyPrice) : roundMoney(roomRow.price_per_night || 0);
        total = roundMoney(spec.totalPrice || 0);
      } else {
        if (!rCheckOut || rCheckOut <= rCheckIn) throw new Error(`تاريخ المغادرة غير صالح للغرفة (${roomRow.room_number}).`);
        const nights = Math.max(1, reservations.countNights(rCheckIn, rCheckOut));
        nightlyRate = spec.customNightlyPrice !== undefined && spec.customNightlyPrice !== '' ? roundMoney(spec.customNightlyPrice) : roundMoney(roomRow.price_per_night || 0);
        total = roundMoney(nights * nightlyRate);
      }

      const effectiveNewCheckout = assertRoomAvailableForRange(roomRow, normType, rCheckIn, rCheckOut, todayStr);
      const specName = String(spec.guestName || '').trim();
      const occupantName = specName || sharedGuest?.name || primaryGuest?.name || 'نزيل';
      const usePrimaryDirectly = !specName && !sharedGuest?.name && primaryGuest?.id;
      const roomGuestId = usePrimaryDirectly
        ? primaryGuest.id
        : resolveOrCreateGuestInTx({
          name: occupantName,
          phone: spec.guestPhone ?? sharedGuest?.phone ?? primaryGuest?.phone ?? '',
          idNumber: spec.guestIdNumber ?? sharedGuest?.idNumber ?? '',
          nationality: spec.guestNationality || sharedGuest?.nationality || primaryGuest?.nationality || 'سعودي'
        });

      const stmt = db.prepare(`
        INSERT INTO reservations (
          guest_id, room_id, group_id, company_id,
          check_in_date, check_out_date,
          total_price, paid_amount, deposit_amount, payment_method, payment_status, status,
          booking_type, custom_nightly_price, monthly_rate_snapshot, monthly_extension_amount,
          monthly_months_count, discount_amount, discount_reason, is_early_checkin, actual_check_in_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, 0, 0, 'نقداً', 'غير مدفوع', 'مؤكد', ?, ?, ?, 0, ?, 0, '', 0, NULL)
      `);
      stmt.run([
        roomGuestId,
        roomRow.id,
        gid,
        rCheckIn,
        rCheckOut || '',
        total,
        normType,
        normType === 'حجز شهري' ? null : nightlyRate,
        monthlyRateSnapshot,
        normType === 'حجز شهري' ? stayMonths : 1
      ]);
      stmt.free();

      const newResId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);
      if (normType === 'حجز شهري') {
        reservations.createInitialMonthlyPeriods({
          reservationId: newResId,
          startDate: rCheckIn,
          endDate: rCheckOut,
          months: stayMonths,
          monthlyRate: monthlyRateSnapshot,
          discountPerMonth: 0
        });
      }

      computeRoomStatusAfterBooking(roomRow.id, rCheckIn, effectiveNewCheckout, todayStr);
      addedIds.push(newResId);
      addedTotalCost = roundMoney(addedTotalCost + total);
      if (!addedMinIn || rCheckIn < addedMinIn) addedMinIn = rCheckIn;
      if (rCheckOut && (!addedMaxOut || rCheckOut > addedMaxOut)) addedMaxOut = rCheckOut;
      addedRoomsSnapshot.push({
        reservationId: newResId,
        roomNumber: roomRow.room_number,
        roomType: roomRow.type,
        guestName: occupantName,
        rate: normType === 'حجز شهري' ? monthlyRateSnapshot : nightlyRate,
        monthsCount: normType === 'حجز شهري' ? stayMonths : 0,
        nights: normType === 'استخدام يومي' ? 1 : (rCheckOut ? Math.max(1, reservations.countNights(rCheckIn, rCheckOut)) : 1),
        checkInDate: rCheckIn,
        checkOutDate: rCheckOut || '',
        grossAmount: total,
        discountAmount: 0,
        netAmount: total
      });
    }

    // Record a dedicated billing cycle entry for the newly attached rooms so billingCycles stay balanced with grandTotal
    const existingCyclesCount = Number(queryOne('SELECT COUNT(*) AS count FROM group_billing_cycles WHERE group_id = ?', [gid])?.count || 0);
    if (existingCyclesCount > 0 && addedRoomsSnapshot.length > 0) {
      const nextIdx = Number(queryOne('SELECT COALESCE(MAX(cycle_index), 0) AS max_idx FROM group_billing_cycles WHERE group_id = ?', [gid])?.max_idx || 0) + 1;
      const addTitle = addedRoomsSnapshot.length === 1
        ? `إضافة وحدة (${addedRoomsSnapshot[0].roomNumber})`
        : `إضافة ${addedRoomsSnapshot.length} وحدات`;
      const addCycleStmt = db.prepare(`
        INSERT INTO group_billing_cycles (
          group_id, cycle_index, cycle_kind, title, start_date, end_date,
          months_count, gross_amount, discount_amount, net_amount, rooms_snapshot_json
        ) VALUES (?, ?, 'extension', ?, ?, ?, 0, ?, 0, ?, ?)
      `);
      addCycleStmt.run([
        gid,
        nextIdx,
        addTitle,
        addedMinIn || grp.check_in_date,
        addedMaxOut || grp.check_out_date || '',
        addedTotalCost,
        addedTotalCost,
        JSON.stringify(addedRoomsSnapshot)
      ]);
      addCycleStmt.free();
    }

    // Update group date bounds if extended
    const bounds = queryOne(`
      SELECT MIN(check_in_date) AS min_in, MAX(NULLIF(check_out_date, '')) AS max_out
      FROM reservations WHERE group_id = ? AND status != 'ملغي'
    `, [gid]);
    if (bounds?.min_in) {
      const upd = db.prepare('UPDATE reservation_groups SET check_in_date = ?, check_out_date = ? WHERE id = ?');
      upd.run([bounds.min_in, bounds.max_out || grp.check_out_date || '', gid]);
      upd.free();
    }

    reservations.syncGroupStatus(gid);
    db.run('COMMIT;');
    saveToFile();
    return { success: true, groupId: gid, addedReservationIds: addedIds, userId };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

function getAllReservationGroups({ search = '', status = 'all', guestId = null } = {}) {
  const conditions = [];
  const params = [];

  if (guestId) {
    conditions.push('rg.primary_guest_id = ?');
    params.push(parseInt(guestId, 10));
  }

  if (status && status !== 'all') {
    if (status === 'cancelled' || status === 'ملغي') {
      conditions.push("rg.status IN ('ملغي', 'ملغي جزئي')");
    } else {
      conditions.push('rg.status = ?');
      params.push(status);
    }
  }

  const q = String(search || '').trim();
  if (q) {
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    conditions.push(`(
      LOWER(rg.group_code) LIKE LOWER(?) ESCAPE '\\'
      OR LOWER(COALESCE(pg.name, c.name, '')) LIKE LOWER(?) ESCAPE '\\'
      OR COALESCE(pg.phone, c.phone, '') LIKE ? ESCAPE '\\'
      OR COALESCE(pg.id_number, '') LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1 FROM reservations r
        JOIN rooms rm ON rm.id = r.room_id
        LEFT JOIN guests g2 ON g2.id = r.guest_id
        WHERE r.group_id = rg.id AND (
          CAST(rm.room_number AS TEXT) LIKE ? ESCAPE '\\'
          OR LOWER(COALESCE(g2.name, '')) LIKE LOWER(?) ESCAPE '\\'
        )
      )
    )`);
    params.push(like, like, like, like, like, like);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = queryAll(`
    SELECT
      rg.*,
      COALESCE(pg.name, c.name, '') AS guest_name,
      COALESCE(pg.phone, c.phone, '') AS guest_phone,
      COALESCE(pg.id_number, '') AS guest_id_number,
      COALESCE(pg.nationality, 'سعودي') AS guest_nationality,
      (SELECT COUNT(*) FROM reservations r WHERE r.group_id = rg.id) AS total_rooms_count,
      (SELECT COUNT(*) FROM reservations r WHERE r.group_id = rg.id AND r.status = 'مؤكد') AS active_rooms_count,
      (SELECT COUNT(*) FROM reservations r WHERE r.group_id = rg.id AND r.status = 'مكتمل') AS completed_rooms_count,
      (SELECT COUNT(*) FROM reservations r WHERE r.group_id = rg.id AND r.status = 'ملغي') AS cancelled_rooms_count,
      (SELECT GROUP_CONCAT(rm.room_number, '، ') FROM reservations r JOIN rooms rm ON rm.id = r.room_id WHERE r.group_id = rg.id) AS room_numbers,
      COALESCE((SELECT SUM(r.total_price) FROM reservations r WHERE r.group_id = rg.id AND r.status != 'ملغي'), 0) AS total_price,
      COALESCE((SELECT SUM(r.discount_amount) FROM reservations r WHERE r.group_id = rg.id AND r.status != 'ملغي'), 0) AS total_discount,
      COALESCE((
        SELECT SUM(COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.reservation_id = r.id), r.paid_amount, 0))
        FROM reservations r
        WHERE r.group_id = rg.id
      ), 0) AS total_paid,
      COALESCE((
        SELECT SUM(COALESCE((SELECT SUM(CASE WHEN dm.movement_type IN ('collected', 'reconciled') THEN dm.amount ELSE -dm.amount END) FROM deposit_movements dm WHERE dm.reservation_id = r.id), 0))
        FROM reservations r
        WHERE r.group_id = rg.id
      ), 0) AS total_deposit
    FROM reservation_groups rg
    LEFT JOIN guests pg ON pg.id = rg.primary_guest_id
    LEFT JOIN companies c ON c.id = rg.company_id
    ${whereClause}
    ORDER BY rg.id DESC
  `, params);

  return rows.map((row) => {
    const totalPrice = roundMoney(row.total_price || 0);
    const totalPaid = roundMoney(row.total_paid || 0);
    const rawRemaining = roundMoney(totalPrice - totalPaid);
    const remainingBalance = Math.max(0, rawRemaining);
    const creditBalance = rawRemaining < -0.005 ? roundMoney(Math.abs(rawRemaining)) : 0;
    let paymentStatus = 'غير مدفوع';
    if (row.status === 'ملغي') {
      paymentStatus = 'ملغي';
    } else if (creditBalance > 0) {
      paymentStatus = 'رصيد دائن';
    } else if (remainingBalance <= 0.005 && (totalPrice > 0 || totalPaid > 0 || row.status === 'مكتمل')) {
      paymentStatus = 'مدفوع بالكامل';
    } else if (totalPaid > 0) {
      paymentStatus = 'مدفوع جزئياً';
    }

    return {
      ...row,
      total_price: totalPrice,
      total_discount: roundMoney(row.total_discount || 0),
      total_paid: totalPaid,
      total_deposit: roundMoney(Math.max(0, row.total_deposit || 0)),
      remaining_balance: remainingBalance,
      credit_balance: creditBalance,
      payment_status: paymentStatus
    };
  });
}

function getReservationGroupById(groupId) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) return null;

  const grp = queryOne('SELECT * FROM reservation_groups WHERE id = ?', [gid]);
  if (!grp) return null;

  const primaryGuest = resolvePrimaryGuestRecord(grp);

  const childRows = queryAll(`
    SELECT
      r.*,
      COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.reservation_id = r.id), r.paid_amount, 0) AS ledger_paid_amount,
      COALESCE((SELECT SUM(CASE WHEN dm.movement_type IN ('collected', 'reconciled') THEN dm.amount ELSE -dm.amount END) FROM deposit_movements dm WHERE dm.reservation_id = r.id), 0) AS deposit_ledger_balance,
      g.name AS guest_name,
      g.phone AS guest_phone,
      g.id_number AS guest_id_number,
      g.nationality AS guest_nationality,
      rm.room_number,
      rm.type AS room_type,
      rm.price_per_night,
      rm.monthly_price,
      rm.status AS room_status
    FROM reservations r
    JOIN guests g ON g.id = r.guest_id
    JOIN rooms rm ON rm.id = r.room_id
    WHERE r.group_id = ?
    ORDER BY rm.room_number ASC, r.id ASC
  `, [gid]);

  const todayStr = getCurrentBusinessDate();

  let grossSubtotal = 0;
  let totalDiscount = 0;
  let totalLateFees = 0;
  let grandTotal = 0;
  let totalPaid = 0;
  let totalDeposit = 0;
  let activeRoomsCount = 0;
  let completedRoomsCount = 0;
  let cancelledRoomsCount = 0;

  const rooms = childRows.map((r) => {
    const isCancelled = r.status === 'ملغي';
    const isActive = r.status === 'مؤكد';
    if (isActive) activeRoomsCount += 1;
    else if (r.status === 'مكتمل') completedRoomsCount += 1;
    else if (isCancelled) cancelledRoomsCount += 1;

    const storedTotal = isCancelled ? 0 : roundMoney(r.total_price || 0);
    const discount = isCancelled ? 0 : roundMoney(r.discount_amount || 0);
    const lateFee = isCancelled ? 0 : roundMoney(r.late_checkout_fee || 0);
    const paid = roundMoney(r.ledger_paid_amount || 0);
    const deposit = roundMoney(Math.max(0, r.deposit_ledger_balance || 0));

    let effectiveTotal = storedTotal;
    const isContract = r.booking_type === 'عقد مفتوح';
    const isOverdue = isActive && !isContract && r.check_out_date && r.check_out_date < todayStr;
    if (isActive && (isOverdue || isContract) && r.check_in_date) {
      try {
        if (isOverdue && r.booking_type === 'حجز شهري') {
          const overdueNights = Math.max(1, reservations.countNights(r.check_out_date, todayStr));
          const dailyRate = roundMoney(r.custom_nightly_price || r.price_per_night || ((r.monthly_rate_snapshot || r.monthly_price || 0) / 30));
          let contractBase = storedTotal;
          try {
            contractBase = reservations.computeContractValue(r).contractValue;
          } catch (_) { /* fallback to storedTotal */ }
          effectiveTotal = Math.max(storedTotal, roundMoney(contractBase + overdueNights * dailyRate));
        } else {
          const segs = reservations.computeStaySegments(r, todayStr);
          const accrued = Math.max(0, roundMoney(segs.totalBaseCharge - discount));
          effectiveTotal = Math.max(storedTotal, accrued);
        }
      } catch (_) { /* keep storedTotal */ }
    }

    const nights = r.booking_type === 'استخدام يومي'
      ? 1
      : (r.check_in_date && r.check_out_date && r.check_out_date > r.check_in_date
        ? Math.max(1, reservations.countNights(r.check_in_date, r.check_out_date))
        : (isContract ? Math.max(1, reservations.countNights(r.check_in_date, todayStr) || 1) : 1));

    const effectiveRate = r.booking_type === 'حجز شهري'
      ? roundMoney(r.monthly_rate_snapshot || r.monthly_price || 0)
      : roundMoney(r.custom_nightly_price || r.price_per_night || 0);

    const rowGross = isCancelled ? 0 : roundMoney(effectiveTotal + discount - lateFee);
    const remaining = isCancelled ? 0 : roundMoney(Math.max(0, effectiveTotal - paid));

    if (!isCancelled) {
      grossSubtotal = roundMoney(grossSubtotal + rowGross);
      totalDiscount = roundMoney(totalDiscount + discount);
      totalLateFees = roundMoney(totalLateFees + lateFee);
      grandTotal = roundMoney(grandTotal + effectiveTotal);
    }
    totalPaid = roundMoney(totalPaid + paid);
    totalDeposit = roundMoney(totalDeposit + deposit);

    return {
      ...r,
      nights,
      effective_rate: effectiveRate,
      gross_amount: rowGross,
      effective_total: effectiveTotal,
      ledger_paid_amount: paid,
      remaining_balance: remaining,
      deposit_ledger_balance: deposit
    };
  });

  // Master group payment receipts
  const groupPayments = queryAll(`
    SELECT
      gp.*,
      u.username AS staff_username,
      (SELECT COUNT(*) FROM payments p WHERE p.group_payment_id = gp.id) AS allocated_rooms_count
    FROM group_payments gp
    LEFT JOIN users u ON u.id = gp.user_id
    WHERE gp.group_id = ?
    ORDER BY gp.id ASC
  `, [gid]);

  // Any individual payments made directly on a child reservation (not via group_payments)
  const individualPayments = queryAll(`
    SELECT
      p.*,
      rm.room_number,
      u.username AS staff_username
    FROM payments p
    JOIN reservations r ON r.id = p.reservation_id
    JOIN rooms rm ON rm.id = r.room_id
    LEFT JOIN users u ON u.id = p.user_id
    WHERE r.group_id = ?
      AND p.group_payment_id IS NULL
      AND p.payment_method != 'تسوية داخلية'
    ORDER BY p.id ASC
  `, [gid]);

  // Compute exact collected vs refunded across all external child payments (excluding zero-net internal rebalancing)
  const allChildPayments = queryAll(`
    SELECT p.amount, p.payment_method
    FROM payments p
    JOIN reservations r ON r.id = p.reservation_id
    WHERE r.group_id = ?
      AND p.payment_method != 'تسوية داخلية'
  `, [gid]);
  let totalCollected = 0;
  let totalRefunded = 0;
  for (const p of allChildPayments) {
    const amt = roundMoney(p.amount || 0);
    if (amt > 0) totalCollected = roundMoney(totalCollected + amt);
    else if (amt < 0) totalRefunded = roundMoney(totalRefunded + Math.abs(amt));
  }

  const rawRemaining = roundMoney(grandTotal - totalPaid);
  const remainingBalance = Math.max(0, rawRemaining);
  const creditBalance = rawRemaining < -0.005 ? roundMoney(Math.abs(rawRemaining)) : 0;

  let paymentStatus = 'غير مدفوع';
  if (grp.status === 'ملغي') {
    paymentStatus = 'ملغي';
  } else if (creditBalance > 0) {
    paymentStatus = 'رصيد دائن';
  } else if (remainingBalance <= 0.005 && (grandTotal > 0 || totalPaid > 0 || grp.status === 'مكتمل')) {
    paymentStatus = 'مدفوع بالكامل';
  } else if (totalPaid > 0) {
    paymentStatus = 'مدفوع جزئياً';
  }

  // Deposit movements across all rooms in this corporate group
  const depositMovements = queryAll(`
    SELECT
      dm.*,
      rm.room_number,
      u.username AS staff_username
    FROM deposit_movements dm
    JOIN reservations r ON r.id = dm.reservation_id
    JOIN rooms rm ON rm.id = r.room_id
    LEFT JOIN users u ON u.id = dm.user_id
    WHERE r.group_id = ?
    ORDER BY dm.id ASC
  `, [gid]);

  // Billing cycles (initial stay block + each separate extension cycle)
  const rawCycles = queryAll(`
    SELECT * FROM group_billing_cycles
    WHERE group_id = ?
    ORDER BY cycle_index ASC, id ASC
  `, [gid]);

  let billingCycles = [];
  if (rawCycles.length > 0) {
    // 1. Reconcile each cycle's room snapshot & net_amount against current room statuses/totals
    //    so cancellations, early checkouts, custom settlements, checkout discounts, and late fees
    //    never leave stale cycle totals or phantom remaining balances.
    const parsedCycles = rawCycles.map((c) => {
      let snapshotRooms = [];
      try {
        snapshotRooms = c.rooms_snapshot_json ? JSON.parse(c.rooms_snapshot_json) : [];
      } catch (_) {
        snapshotRooms = [];
      }
      snapshotRooms = Array.isArray(snapshotRooms)
        ? snapshotRooms.map((sr) => ({
          ...sr,
          reservationId: Number(sr.reservationId || 0),
          grossAmount: roundMoney(sr.grossAmount || 0),
          discountAmount: roundMoney(sr.discountAmount || 0),
          netAmount: roundMoney(sr.netAmount || 0),
          isCancelled: false
        }))
        : [];
      return {
        raw: c,
        id: c.id,
        snapshotRooms,
        grossAmount: roundMoney(c.gross_amount || 0),
        discountAmount: roundMoney(c.discount_amount || 0),
        netAmount: roundMoney(c.net_amount || 0)
      };
    });

    if (grp.status === 'ملغي') {
      for (const pc of parsedCycles) {
        for (const sr of pc.snapshotRooms) {
          sr.grossAmount = 0;
          sr.discountAmount = 0;
          sr.netAmount = 0;
          sr.isCancelled = true;
        }
        pc.grossAmount = 0;
        pc.discountAmount = 0;
        pc.netAmount = 0;
      }
    } else {
      // Reconcile per room across all cycles containing that room
      for (const r of rooms) {
        const rid = Number(r.id);
        const roomEntries = [];
        for (const pc of parsedCycles) {
          for (const sr of pc.snapshotRooms) {
            if (sr.reservationId === rid) {
              roomEntries.push({ pc, sr });
            }
          }
        }
        if (roomEntries.length === 0) continue;

        if (r.status === 'ملغي') {
          for (const { sr } of roomEntries) {
            sr.grossAmount = 0;
            sr.discountAmount = 0;
            sr.netAmount = 0;
            sr.isCancelled = true;
          }
          continue;
        }

        const sumRoomCycleNet = roundMoney(roomEntries.reduce((s, e) => s + e.sr.netAmount, 0));
        const targetRoomTotal = roundMoney(r.effective_total || 0);
        if (targetRoomTotal < sumRoomCycleNet - 0.005) {
          // Reduction (early checkout, custom settlement, checkout discount): deduct from latest cycle backwards
          let toDeduct = roundMoney(sumRoomCycleNet - targetRoomTotal);
          for (let i = roomEntries.length - 1; i >= 0 && toDeduct > 0.005; i--) {
            const sr = roomEntries[i].sr;
            const take = roundMoney(Math.min(toDeduct, sr.netAmount));
            sr.netAmount = roundMoney(sr.netAmount - take);
            sr.grossAmount = roundMoney(sr.netAmount + sr.discountAmount);
            toDeduct = roundMoney(toDeduct - take);
          }
        } else if (targetRoomTotal > sumRoomCycleNet + 0.005) {
          // Increase (overdue nights, late fee, or custom upward settlement): add to room's latest cycle
          const extra = roundMoney(targetRoomTotal - sumRoomCycleNet);
          const lastSr = roomEntries[roomEntries.length - 1].sr;
          lastSr.netAmount = roundMoney(lastSr.netAmount + extra);
          lastSr.grossAmount = roundMoney(lastSr.grossAmount + extra);
        }
      }

      for (const pc of parsedCycles) {
        if (pc.snapshotRooms.length > 0) {
          pc.grossAmount = roundMoney(pc.snapshotRooms.reduce((s, sr) => s + sr.grossAmount, 0));
          pc.discountAmount = roundMoney(pc.snapshotRooms.reduce((s, sr) => s + sr.discountAmount, 0));
          pc.netAmount = roundMoney(pc.snapshotRooms.reduce((s, sr) => s + sr.netAmount, 0));
        }
      }

      // Final guard if legacy snapshot lacked reservationId mappings
      const totalCycleNet = roundMoney(parsedCycles.reduce((s, pc) => s + pc.netAmount, 0));
      if (Math.abs(totalCycleNet - grandTotal) > 0.005 && parsedCycles.length > 0) {
        if (grandTotal < totalCycleNet) {
          let rem = roundMoney(totalCycleNet - grandTotal);
          for (let i = parsedCycles.length - 1; i >= 0 && rem > 0.005; i--) {
            const take = roundMoney(Math.min(rem, parsedCycles[i].netAmount));
            parsedCycles[i].netAmount = roundMoney(parsedCycles[i].netAmount - take);
            parsedCycles[i].grossAmount = roundMoney(parsedCycles[i].netAmount + parsedCycles[i].discountAmount);
            rem = roundMoney(rem - take);
          }
        } else {
          const extra = roundMoney(grandTotal - totalCycleNet);
          const lastPc = parsedCycles[parsedCycles.length - 1];
          lastPc.netAmount = roundMoney(lastPc.netAmount + extra);
          lastPc.grossAmount = roundMoney(lastPc.grossAmount + extra);
        }
      }
    }

    // 2. Allocate payments & refunds accurately:
    //    (a) Linked positive payments -> their cycle_id first
    //    (b) Refunds -> linked cycle_id first, then individual-room refunds to cycles containing that room
    //        (reverse order), then unlinked group refunds (reverse order)
    //    (c) Spill any cycle overpayment excess FIFO into unpaid cycles
    //    (d) Allocate unlinked positive payments FIFO into unpaid cycles
    const cycleNetMap = new Map(parsedCycles.map((pc) => [pc.id, pc.netAmount]));
    const cyclePaidMap = new Map(parsedCycles.map((pc) => [pc.id, 0]));
    const cycleReceiptsMap = new Map(parsedCycles.map((pc) => [pc.id, []]));
    const unlinkedPositive = [];
    const refundEntries = [];

    for (const gp of groupPayments) {
      const amt = roundMoney(gp.amount || 0);
      if (amt > 0.005) {
        if (gp.cycle_id && cyclePaidMap.has(gp.cycle_id)) {
          cyclePaidMap.set(gp.cycle_id, roundMoney((cyclePaidMap.get(gp.cycle_id) || 0) + amt));
          cycleReceiptsMap.get(gp.cycle_id).push(gp);
        } else {
          unlinkedPositive.push(gp);
        }
      } else if (amt < -0.005) {
        if (gp.cycle_id && cyclePaidMap.has(gp.cycle_id)) {
          cyclePaidMap.set(gp.cycle_id, roundMoney((cyclePaidMap.get(gp.cycle_id) || 0) + amt));
          cycleReceiptsMap.get(gp.cycle_id).push(gp);
        } else {
          refundEntries.push(gp);
        }
      }
    }
    for (const ip of individualPayments) {
      const amt = roundMoney(ip.amount || 0);
      if (amt > 0.005) {
        unlinkedPositive.push({
          master_receipt_number: ip.receipt_number,
          reservation_id: ip.reservation_id,
          amount: amt,
          payment_method: ip.payment_method,
          payment_date: ip.payment_date,
          business_date: ip.business_date,
          notes: ip.notes
        });
      } else if (amt < -0.005) {
        refundEntries.push({
          master_receipt_number: ip.receipt_number,
          reservation_id: ip.reservation_id,
          amount: amt,
          payment_method: ip.payment_method,
          payment_date: ip.payment_date,
          business_date: ip.business_date,
          notes: ip.notes
        });
      }
    }

    // Apply refunds (room-scoped first for individual refunds, then reverse cycle order)
    for (const ref of refundEntries) {
      let remRefund = Math.abs(roundMoney(ref.amount || 0));
      const refResId = Number(ref.reservation_id || 0);
      if (refResId > 0) {
        for (let i = parsedCycles.length - 1; i >= 0 && remRefund > 0.005; i--) {
          const pc = parsedCycles[i];
          if (!pc.snapshotRooms.some((sr) => sr.reservationId === refResId)) continue;
          const paidHere = Math.max(0, roundMoney(cyclePaidMap.get(pc.id) || 0));
          if (paidHere > 0.005) {
            const deduct = roundMoney(Math.min(remRefund, paidHere));
            cyclePaidMap.set(pc.id, roundMoney(paidHere - deduct));
            cycleReceiptsMap.get(pc.id).push({ ...ref, allocated_amount: -deduct });
            remRefund = roundMoney(remRefund - deduct);
          }
        }
      }
      for (let i = parsedCycles.length - 1; i >= 0 && remRefund > 0.005; i--) {
        const cid = parsedCycles[i].id;
        const paidHere = Math.max(0, roundMoney(cyclePaidMap.get(cid) || 0));
        if (paidHere > 0.005) {
          const deduct = roundMoney(Math.min(remRefund, paidHere));
          cyclePaidMap.set(cid, roundMoney(paidHere - deduct));
          cycleReceiptsMap.get(cid).push({ ...ref, allocated_amount: -deduct });
          remRefund = roundMoney(remRefund - deduct);
        }
      }
    }

    // Spill any excess from cycles whose linked payments exceed their netAmount FIFO into unpaid cycles
    for (const pc of parsedCycles) {
      const paidHere = roundMoney(cyclePaidMap.get(pc.id) || 0);
      const netHere = roundMoney(cycleNetMap.get(pc.id) || 0);
      if (paidHere > netHere + 0.005) {
        let excess = roundMoney(paidHere - netHere);
        const sourceReceipts = cycleReceiptsMap.get(pc.id) || [];
        const lastPos = [...sourceReceipts].reverse().find((x) => Number(x.allocated_amount ?? x.amount ?? 0) > 0.005) || null;
        for (const target of parsedCycles) {
          if (excess <= 0.005) break;
          if (target.id === pc.id) continue;
          const tPaid = roundMoney(cyclePaidMap.get(target.id) || 0);
          const tCap = Math.max(0, roundMoney((cycleNetMap.get(target.id) || 0) - tPaid));
          if (tCap > 0.005) {
            const transfer = roundMoney(Math.min(excess, tCap));
            cyclePaidMap.set(pc.id, roundMoney((cyclePaidMap.get(pc.id) || 0) - transfer));
            cyclePaidMap.set(target.id, roundMoney(tPaid + transfer));
            if (lastPos) {
              const curAlloc = lastPos.allocated_amount !== undefined ? roundMoney(lastPos.allocated_amount) : roundMoney(lastPos.amount || 0);
              lastPos.allocated_amount = Math.max(0, roundMoney(curAlloc - transfer));
              cycleReceiptsMap.get(target.id).push({ ...lastPos, allocated_amount: transfer });
            }
            excess = roundMoney(excess - transfer);
          }
        }
      }
    }

    // Allocate unlinked positive payments FIFO
    for (const up of unlinkedPositive) {
      let remToAlloc = roundMoney(up.amount || 0);
      for (const pc of parsedCycles) {
        if (remToAlloc <= 0.005) break;
        const already = cyclePaidMap.get(pc.id) || 0;
        const cap = Math.max(0, roundMoney((cycleNetMap.get(pc.id) || 0) - already));
        if (cap > 0.005) {
          const take = roundMoney(Math.min(remToAlloc, cap));
          cyclePaidMap.set(pc.id, roundMoney(already + take));
          cycleReceiptsMap.get(pc.id).push({ ...up, allocated_amount: take });
          remToAlloc = roundMoney(remToAlloc - take);
        }
      }
      if (remToAlloc > 0.005 && parsedCycles.length > 0) {
        const lastId = parsedCycles[parsedCycles.length - 1].id;
        cyclePaidMap.set(lastId, roundMoney((cyclePaidMap.get(lastId) || 0) + remToAlloc));
        cycleReceiptsMap.get(lastId).push({ ...up, allocated_amount: remToAlloc });
      }
    }

    billingCycles = parsedCycles.map((pc) => {
      const c = pc.raw;
      const netAmount = pc.netAmount;
      const paidInCycle = Math.max(0, roundMoney(cyclePaidMap.get(c.id) || 0));
      const remInCycle = Math.max(0, roundMoney(netAmount - paidInCycle));
      const cyclePayStatus = grp.status === 'ملغي'
        ? 'ملغي'
        : (remInCycle <= 0.005 && (netAmount > 0 || paidInCycle > 0 || grp.status === 'مكتمل')
          ? 'مدفوع بالكامل'
          : (paidInCycle > 0.005 ? 'مدفوع جزئياً' : 'غير مدفوع'));
      return {
        id: c.id,
        cycleIndex: c.cycle_index,
        cycleKind: c.cycle_kind,
        title: c.title,
        startDate: c.start_date,
        endDate: c.end_date,
        monthsCount: c.months_count || 1,
        grossAmount: pc.grossAmount,
        discountAmount: pc.discountAmount,
        netAmount,
        paidAmount: paidInCycle,
        remainingBalance: remInCycle,
        paymentStatus: cyclePayStatus,
        rooms: pc.snapshotRooms,
        receipts: cycleReceiptsMap.get(c.id) || [],
        createdAt: c.created_at
      };
    });
  } else {
    // Legacy fallback: 1 unified cycle representing the full group
    billingCycles = [{
      id: 0,
      cycleIndex: 1,
      cycleKind: 'initial',
      title: grp.booking_type === 'حجز شهري' ? 'سند الإقامة الشهري' : 'الفترة الأساسية',
      startDate: grp.check_in_date,
      endDate: grp.check_out_date,
      monthsCount: Math.max(1, rooms[0]?.monthly_months_count || 1),
      grossAmount: grossSubtotal,
      discountAmount: totalDiscount,
      netAmount: grandTotal,
      paidAmount: totalPaid,
      remainingBalance,
      paymentStatus,
      rooms: rooms.map((r) => ({
        reservationId: r.id,
        roomNumber: r.room_number,
        roomType: r.room_type,
        guestName: r.guest_name,
        rate: r.effective_rate,
        monthsCount: r.monthly_months_count || 1,
        nights: r.nights,
        checkInDate: r.check_in_date,
        checkOutDate: r.check_out_date,
        grossAmount: r.gross_amount,
        discountAmount: r.discount_amount,
        netAmount: r.effective_total
      })),
      receipts: groupPayments,
      createdAt: grp.created_at
    }];
  }

  const invoiceYear = (grp.created_at ? new Date(grp.created_at).getFullYear() : new Date().getFullYear()) || new Date().getFullYear();
  const invoiceNumber = `SND-GRP-${invoiceYear}-${String(grp.id).padStart(5, '0')}`;

  return {
    group: grp,
    invoiceNumber,
    primaryGuest,
    rooms,
    groupPayments,
    individualPayments,
    depositMovements,
    billingCycles,
    financials: {
      grossSubtotal,
      totalDiscount,
      totalLateFees,
      grandTotal,
      totalPaid,
      totalCollected,
      totalRefunded,
      remainingBalance,
      creditBalance,
      totalDeposit,
      paymentStatus,
      activeRoomsCount,
      completedRoomsCount,
      cancelledRoomsCount,
      totalRoomsCount: rooms.length
    }
  };
}

function getGroupInvoiceData(groupId) {
  return getReservationGroupById(groupId);
}

/**
 * Add a lump-sum payment to a corporate group reservation.
 * Records 1 master receipt in `group_payments` + exact allocated rows in `payments`.
 */
function addGroupPayment({ groupId, amount, paymentMethod = 'نقداً', userId = null, notes = '', cycleId = null } = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const payAmount = roundMoney(amount);
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new Error('يرجى إدخال مبلغ سداد صحيح وموجب أكبر من الصفر.');
  }

  const detail = getReservationGroupById(gid);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');
  if (detail.group.status === 'ملغي') {
    throw new Error('لا يمكن تسجيل دفعات لمجموعة ملغاة.');
  }

  const nonCancelledRooms = detail.rooms.filter((r) => r.status !== 'ملغي');
  if (nonCancelledRooms.length === 0) {
    throw new Error('لا توجد غرف نشطة أو مكتملة لتسجيل الدفعة عليها.');
  }

  const isOpenContract = detail.group.booking_type === 'عقد مفتوح';
  const groupRemaining = detail.financials.remainingBalance;
  if (!isOpenContract) {
    if (groupRemaining <= 0.005) {
      throw new Error('الحجز متعدد الغرف مسدد بالكامل بالفعل، ولا يوجد رصيد متبقي مستحق.');
    }
    if (roundMoney(payAmount - groupRemaining) > 0.005) {
      throw new Error(
        `المبلغ المدفوع (${payAmount.toLocaleString()} ريال) يتجاوز الرصيد المتبقي على المجموعة (${groupRemaining.toLocaleString()} ريال).`
      );
    }
  }

  const targets = nonCancelledRooms
    .filter((r) => isOpenContract || roundMoney(r.effective_total - r.ledger_paid_amount) > 0.005)
    .map((r) => ({
      id: r.id,
      room_number: r.room_number,
      booking_type: r.booking_type,
      check_in_date: r.check_in_date,
      check_out_date: r.check_out_date,
      effectiveTotal: r.effective_total,
      currentPaid: r.ledger_paid_amount
    }));

  if (targets.length === 0) {
    throw new Error('لا توجد غرف ذات رصيد مستحق لتوزيع الدفعة عليها.');
  }

  db.run('BEGIN TRANSACTION;');
  try {
    const result = recordMasterGroupPaymentInTx({
      groupId: gid,
      groupCode: detail.group.group_code,
      amount: payAmount,
      paymentMethod,
      paymentType: 'balance_payment',
      userId,
      notes: notes || `سداد دفعة حجز متعدد الغرف (${detail.group.group_code})`,
      childTargets: targets,
      bookingType: detail.group.booking_type,
      cycleId: cycleId ? parseInt(cycleId, 10) : null
    });

    db.run('COMMIT;');
    saveToFile();

    const updated = getReservationGroupById(gid);
    return {
      success: true,
      ...result,
      groupId: gid,
      groupCode: detail.group.group_code,
      newTotalPaid: updated.financials.totalPaid,
      grandTotal: updated.financials.grandTotal,
      remainingBalance: updated.financials.remainingBalance,
      paymentStatus: updated.financials.paymentStatus
    };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

/**
 * Computes authoritative per-room checkout settlement figures for every active room
 * in a corporate group, matching db/reservations.js (computeCheckoutSettlement) rules:
 * - Daily ('عادي'): actual consumed nights via computeStaySegments; strict rate reversion
 *   (cancels booking-time discount on early checkout); accrues overdue nights past checkout date.
 * - Monthly ('حجز شهري'): defaults to 'contract' policy on early checkout; Admin 'actual'
 *   exception bills actual nights with strict rate reversion; overdue adds extra daily nights.
 * - Day-Use ('استخدام يومي'): 1 daily unit.
 * - Open Contract ('عقد مفتوح'): elapsed nights * nightly rate minus stored discount.
 */
function computeMonthlyActualStayCharge(r, todayStr, contract) {
  const monthlyRate = roundMoney(r.monthly_rate_snapshot || r.monthly_price || 0);
  const dailyRate = roundMoney(r.custom_nightly_price || r.price_per_night || (monthlyRate > 0 ? monthlyRate / 30 : 0));
  const split = typeof reservations.getFullMonthsAndRemainder === 'function'
    ? reservations.getFullMonthsAndRemainder(r.check_in_date, todayStr)
    : { months: 0, partialNights: Math.max(1, reservations.countNights(r.check_in_date, todayStr)) };

  const fullMonths = Math.max(0, Number(split.months || 0));
  let partialNights = Math.max(0, Number(split.partialNights || 0));
  if (fullMonths === 0 && partialNights === 0) {
    partialNights = 1;
  }

  const fullMonthsCharge = roundMoney(fullMonths * monthlyRate);
  const rawPartialCharge = partialNights > 0 ? roundMoney(partialNights * dailyRate) : 0;
  // User rule: remainder days use room daily rate, capped so partial days never exceed 1 full month
  const remainderCharge = partialNights > 0
    ? (monthlyRate > 0 ? Math.min(monthlyRate, rawPartialCharge) : rawPartialCharge)
    : 0;
  const rawActual = roundMoney(fullMonthsCharge + remainderCharge);
  const cappedActual = contract && contract.baseCharge > 0
    ? Math.min(contract.baseCharge, rawActual)
    : rawActual;

  const totalActualNights = Math.max(1, reservations.countNights(r.check_in_date, todayStr));
  let durationLabel = '';
  if (fullMonths > 0 && partialNights > 0) {
    const mLbl = fullMonths === 1 ? 'شهر' : (fullMonths === 2 ? 'شهران' : `${fullMonths} أشهر`);
    const dLbl = partialNights === 1 ? 'يوم واحد' : (partialNights === 2 ? 'يومان' : `${partialNights} أيام`);
    durationLabel = `${mLbl} و${dLbl}`;
  } else if (fullMonths > 0) {
    durationLabel = fullMonths === 1 ? 'شهر واحد' : (fullMonths === 2 ? 'شهران' : `${fullMonths} أشهر`);
  } else {
    durationLabel = partialNights === 1 ? 'ليلة واحدة' : (partialNights === 2 ? 'ليلتان' : `${partialNights} ليالٍ`);
  }

  return {
    fullMonths,
    partialNights,
    totalActualNights,
    monthlyRate,
    dailyRate,
    fullMonthsCharge,
    remainderCharge,
    actualValue: cappedActual,
    durationLabel
  };
}

function computeGroupRoomCheckoutPlans(detail, {
  lateCheckoutFee = 0,
  discountAmount = 0,
  depositAction = 'refund',
  checkoutPolicy = null,
  settlementMode = null,
  customTotalAmount = null
} = {}) {
  const activeRooms = detail.rooms.filter((r) => r.status === 'مؤكد');
  if (activeRooms.length === 0) {
    throw new Error('لا توجد غرف نشطة (مؤكدة) لتسجيل المغادرة في هذه المجموعة.');
  }

  const todayStr = getCurrentBusinessDate();
  const extraLateFee = roundMoney(lateCheckoutFee || 0);
  const requestedExtraDiscount = roundMoney(discountAmount || 0);
  if (!Number.isFinite(extraLateFee) || extraLateFee < 0) {
    throw new Error('رسوم تأخير المغادرة يجب أن تكون صفراً أو أكبر.');
  }
  if (!Number.isFinite(requestedExtraDiscount) || requestedExtraDiscount < 0) {
    throw new Error('خصم المغادرة يجب أن يكون صفراً أو أكبر.');
  }

  const hasExplicitMode = settlementMode === 'contract' || settlementMode === 'actual' || settlementMode === 'custom';
  const normalizedPolicy = checkoutPolicy === 'actual'
    ? 'actual'
    : (checkoutPolicy === 'custom' ? 'custom' : 'contract');
  const isCustomMode = settlementMode === 'custom' || checkoutPolicy === 'custom';
  const extraDiscount = isCustomMode ? 0 : requestedExtraDiscount;

  let hasEarlyCheckout = false;
  let hasMonthlyEarlyCheckout = false;
  let hasOverdueRooms = false;
  let totalBookingDiscountReverted = 0;

  const basePlans = activeRooms.map((r) => {
    if (r.check_in_date && todayStr < r.check_in_date) {
      throw new Error(`لم تبدأ إقامة الغرفة (${r.room_number}) بعد (الوصول: ${r.check_in_date}). استخدم إلغاء المجموعة بدلاً من تسجيل الخروج.`);
    }

    const isOpenContract = r.booking_type === 'عقد مفتوح';
    const isMonthly = r.booking_type === 'حجز شهري';
    const isDayUse = r.booking_type === 'استخدام يومي';
    const storedDiscount = Math.max(0, roundMoney(r.discount_amount || 0));
    const bookedCheckOut = String(r.check_out_date || '').slice(0, 10);
    const bookedNights = (!isOpenContract && !isDayUse && r.check_in_date && bookedCheckOut && bookedCheckOut > r.check_in_date)
      ? Math.max(1, reservations.countNights(r.check_in_date, bookedCheckOut))
      : 1;

    let actualNights = 1;
    let baseCharge = 0;
    let keptBookingDiscount = 0;
    let bookingDiscountReverted = 0;
    let roomIsEarly = false;
    let roomIsOverdue = false;
    let overdueNights = 0;
    let appliedPolicy = null;
    let contractValue = null;
    let actualValue = null;
    let actualDurationLabel = '';

    // Determine effective mode for this room
    const roomMode = isCustomMode
      ? 'custom'
      : (hasExplicitMode
        ? settlementMode
        : (isMonthly ? normalizedPolicy : 'actual'));

    if (isOpenContract) {
      const stay = reservations.computeStaySegments(r, todayStr);
      actualNights = Math.max(1, stay.totalNights);
      baseCharge = roundMoney(stay.totalBaseCharge);
      keptBookingDiscount = Math.min(baseCharge, storedDiscount);
      contractValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
      actualValue = contractValue;
      actualDurationLabel = `${actualNights} ${actualNights === 1 ? 'ليلة' : 'ليالٍ'}`;
    } else if (isDayUse) {
      actualNights = 1;
      const rate = roundMoney(r.custom_nightly_price || r.price_per_night || 0);
      baseCharge = rate > 0 ? rate : roundMoney((r.total_price || 0) + storedDiscount);
      keptBookingDiscount = Math.min(baseCharge, storedDiscount);
      contractValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
      actualValue = contractValue;
      actualDurationLabel = 'استخدام يومي';
    } else if (isMonthly) {
      const monthlyEarly = reservations.isMonthlyEarlyCheckout(r, todayStr);
      const contract = reservations.computeContractValue(r);
      contractValue = contract.contractValue;

      if (monthlyEarly) {
        roomIsEarly = true;
        hasEarlyCheckout = true;
        hasMonthlyEarlyCheckout = true;
        const smartActual = computeMonthlyActualStayCharge(r, todayStr, contract);
        actualNights = smartActual.totalActualNights;
        actualValue = smartActual.actualValue;
        actualDurationLabel = smartActual.durationLabel;
        appliedPolicy = roomMode;

        if (roomMode === 'actual') {
          baseCharge = actualValue;
          keptBookingDiscount = 0;
          bookingDiscountReverted = storedDiscount;
        } else {
          baseCharge = contract.baseCharge;
          keptBookingDiscount = contract.discountAppliedInFull;
          bookingDiscountReverted = 0;
        }
      } else {
        actualNights = bookedNights;
        baseCharge = contract.baseCharge;
        keptBookingDiscount = contract.discountAppliedInFull;
        if (bookedCheckOut && todayStr > bookedCheckOut) {
          roomIsOverdue = true;
          hasOverdueRooms = true;
          overdueNights = Math.max(1, reservations.countNights(bookedCheckOut, todayStr));
          const dailyRate = roundMoney(r.custom_nightly_price || r.price_per_night || ((r.monthly_rate_snapshot || r.monthly_price || 0) / 30));
          baseCharge = roundMoney(baseCharge + overdueNights * dailyRate);
          actualNights = bookedNights + overdueNights;
          contractValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
        }
        actualValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
        actualDurationLabel = `${r.monthly_months_count || 1} شهر`;
      }
    } else {
      // Standard Daily ('عادي')
      const contract = reservations.computeContractValue(r);
      contractValue = contract.contractValue;
      const stay = reservations.computeStaySegments(r, todayStr);
      actualNights = Math.max(1, stay.totalNights);
      actualValue = roundMoney(stay.totalBaseCharge);
      actualDurationLabel = `${actualNights} ${actualNights === 1 ? 'ليلة' : 'ليالٍ'}`;

      if (bookedCheckOut && todayStr < bookedCheckOut && actualNights < bookedNights) {
        roomIsEarly = true;
        hasEarlyCheckout = true;
        appliedPolicy = roomMode;

        if (roomMode === 'contract') {
          baseCharge = contract.baseCharge;
          keptBookingDiscount = contract.discountAppliedInFull;
          bookingDiscountReverted = 0;
        } else {
          baseCharge = actualValue;
          // Strict rate reversion: booking-time discount cancels on early departure
          keptBookingDiscount = 0;
          bookingDiscountReverted = storedDiscount;
        }
      } else {
        baseCharge = roundMoney(stay.totalBaseCharge);
        keptBookingDiscount = Math.min(baseCharge, storedDiscount);
        if (bookedCheckOut && todayStr > bookedCheckOut) {
          roomIsOverdue = true;
          hasOverdueRooms = true;
          overdueNights = Math.max(1, reservations.countNights(bookedCheckOut, todayStr));
          contractValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
        }
        actualValue = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));
      }
    }

    totalBookingDiscountReverted = roundMoney(totalBookingDiscountReverted + bookingDiscountReverted);
    const roomNetBeforeCheckoutAdj = Math.max(0, roundMoney(baseCharge - keptBookingDiscount));

    return {
      r,
      bookedCheckOut,
      bookedNights,
      actualNights,
      actualDurationLabel,
      roomIsEarly,
      roomIsOverdue,
      overdueNights,
      appliedPolicy,
      contractValue: roundMoney(contractValue !== null ? contractValue : roomNetBeforeCheckoutAdj),
      actualValue: roundMoney(actualValue !== null ? actualValue : roomNetBeforeCheckoutAdj),
      originalCalculatedCharge: roundMoney(contractValue !== null ? contractValue : roomNetBeforeCheckoutAdj),
      baseCharge,
      keptBookingDiscount,
      bookingDiscountReverted,
      roomNetBeforeCheckoutAdj
    };
  });

  const originalContractTotal = roundMoney(basePlans.reduce((sum, p) => sum + p.contractValue, 0));
  const actualStayTotal = roundMoney(basePlans.reduce((sum, p) => sum + p.actualValue, 0));

  let resolvedCustomTotal = null;
  if (isCustomMode) {
    const hasCustomVal = customTotalAmount !== null && customTotalAmount !== undefined && customTotalAmount !== '';
    const parsedCustom = hasCustomVal ? roundMoney(Number(customTotalAmount)) : originalContractTotal;
    if (!Number.isFinite(parsedCustom) || parsedCustom < 0) {
      throw new Error('مبلغ التسوية المخصص يجب أن يكون صفراً أو أكبر.');
    }
    resolvedCustomTotal = parsedCustom;

    const customAllocs = distributeAmountAcrossItems(
      resolvedCustomTotal,
      basePlans.map((p) => ({ id: p.r.id, weight: Math.max(1, p.originalCalculatedCharge || 1) })),
      { allowUncapped: true }
    );
    totalBookingDiscountReverted = 0;
    for (let i = 0; i < basePlans.length; i++) {
      const p = basePlans[i];
      const customShare = customAllocs[i].allocated;
      p.appliedPolicy = 'custom';
      p.roomNetBeforeCheckoutAdj = customShare;
      p.keptBookingDiscount = Math.max(0, roundMoney(p.originalCalculatedCharge - customShare));
      p.bookingDiscountReverted = 0;
    }
  }

  const activeBaseNetTotal = roundMoney(basePlans.reduce((sum, p) => sum + p.roomNetBeforeCheckoutAdj, 0));
  if (extraDiscount > activeBaseNetTotal + 0.005) {
    throw new Error(`خصم المغادرة (${extraDiscount} ريال) يتجاوز صافي قيمة الإقامة المستحقة (${activeBaseNetTotal} ريال).`);
  }

  const feeAllocs = extraLateFee > 0
    ? distributeAmountAcrossItems(
      extraLateFee,
      basePlans.map((p) => ({ id: p.r.id, weight: Math.max(1, p.roomNetBeforeCheckoutAdj || p.originalCalculatedCharge || 1) })),
      { allowUncapped: true }
    )
    : basePlans.map((p) => ({ id: p.r.id, allocated: 0 }));

  const discAllocs = extraDiscount > 0
    ? distributeAmountAcrossItems(
      extraDiscount,
      basePlans.map((p) => ({ id: p.r.id, weight: Math.max(1, p.roomNetBeforeCheckoutAdj), cap: p.roomNetBeforeCheckoutAdj }))
    )
    : basePlans.map((p) => ({ id: p.r.id, allocated: 0 }));

  let activeGrandTotalBeforeAdj = 0;
  let adjustedActiveTotal = 0;
  let activePaid = 0;
  let activeDeposit = 0;
  let depositApplied = 0;
  let depositRefunded = 0;
  let depositRetained = 0;

  const plans = basePlans.map((p, idx) => {
    const feeShare = feeAllocs[idx].allocated;
    const discShare = discAllocs[idx].allocated;
    const roomFinalLateFee = roundMoney((p.r.late_checkout_fee || 0) + feeShare);
    const roomFinalDiscount = roundMoney(p.keptBookingDiscount + discShare);
    const roomFinalTotal = Math.max(0, roundMoney(p.roomNetBeforeCheckoutAdj + feeShare - discShare));

    const roomPaid = roundMoney(p.r.ledger_paid_amount || 0);
    const roomDeposit = roundMoney(p.r.deposit_ledger_balance || 0);

    let roomDepApplied = 0;
    let roomDepRefunded = 0;
    let roomDepRetained = 0;

    if (roomDeposit > 0) {
      if (depositAction === 'apply') {
        const deficit = Math.max(0, roundMoney(roomFinalTotal - roomPaid));
        roomDepApplied = roundMoney(Math.min(roomDeposit, deficit));
        roomDepRefunded = roundMoney(Math.max(0, roomDeposit - roomDepApplied));
      } else if (depositAction === 'retain') {
        roomDepRetained = roomDeposit;
      } else {
        roomDepRefunded = roomDeposit;
      }
    }

    const roomPaidAfterDeposit = roundMoney(roomPaid + roomDepApplied);
    const roomNetDiff = roundMoney(roomFinalTotal - roomPaidAfterDeposit);

    activeGrandTotalBeforeAdj = roundMoney(activeGrandTotalBeforeAdj + p.roomNetBeforeCheckoutAdj);
    adjustedActiveTotal = roundMoney(adjustedActiveTotal + roomFinalTotal);
    activePaid = roundMoney(activePaid + roomPaid);
    activeDeposit = roundMoney(activeDeposit + roomDeposit);
    depositApplied = roundMoney(depositApplied + roomDepApplied);
    depositRefunded = roundMoney(depositRefunded + roomDepRefunded);
    depositRetained = roundMoney(depositRetained + roomDepRetained);

    return {
      ...p,
      feeShare,
      discShare,
      roomFinalLateFee,
      roomFinalDiscount,
      roomFinalTotal,
      roomPaid,
      roomDeposit,
      roomDepApplied,
      roomDepRefunded,
      roomDepRetained,
      roomPaidAfterDeposit,
      roomNetDiff
    };
  });

  const totalNetDiff = roundMoney(plans.reduce((sum, p) => sum + p.roomNetDiff, 0));
  const netDueAtCheckout = totalNetDiff > 0.005 ? totalNetDiff : 0;
  const refundDueFromOverpayment = totalNetDiff < -0.005 ? roundMoney(Math.abs(totalNetDiff)) : 0;

  const effectiveSettlementMode = isCustomMode
    ? 'custom'
    : (hasExplicitMode
      ? settlementMode
      : (hasMonthlyEarlyCheckout ? normalizedPolicy : (hasEarlyCheckout ? 'actual' : 'contract')));

  return {
    todayStr,
    plans,
    extraLateFee,
    extraDiscount,
    settlementMode: effectiveSettlementMode,
    customTotalAmount: resolvedCustomTotal,
    checkoutPolicy: isCustomMode
      ? 'custom'
      : (hasMonthlyEarlyCheckout ? (effectiveSettlementMode === 'actual' ? 'actual' : 'contract') : (hasExplicitMode ? effectiveSettlementMode : null)),
    hasEarlyCheckout,
    hasMonthlyEarlyCheckout,
    hasOverdueRooms,
    totalBookingDiscountReverted,
    originalContractTotal,
    actualStayTotal,
    selectedSettlementTotal: activeGrandTotalBeforeAdj,
    activeGrandTotalBeforeAdj,
    adjustedActiveTotal,
    activePaid,
    activeDeposit,
    depositAction,
    depositApplied,
    depositRefunded,
    depositRetained,
    netDueAtCheckout,
    refundDueFromOverpayment
  };
}

/**
 * Preview aggregated checkout settlement for all active rooms in a corporate group.
 */
function previewGroupCheckout(groupId, {
  lateCheckoutFee = 0,
  discountAmount = 0,
  depositAction = 'refund',
  checkoutPolicy = null,
  settlementMode = null,
  customTotalAmount = null
} = {}) {
  const detail = getReservationGroupById(groupId);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');

  const calc = computeGroupRoomCheckoutPlans(detail, {
    lateCheckoutFee,
    discountAmount,
    depositAction,
    checkoutPolicy,
    settlementMode,
    customTotalAmount
  });

  return {
    groupId: detail.group.id,
    groupCode: detail.group.group_code,
    bookingType: detail.group.booking_type,
    primaryGuestId: detail.primaryGuest?.id || null,
    guestName: detail.primaryGuest?.name || '',
    checkoutDate: calc.todayStr,
    activeRoomsCount: calc.plans.length,
    hasEarlyCheckout: calc.hasEarlyCheckout,
    hasMonthlyEarlyCheckout: calc.hasMonthlyEarlyCheckout,
    hasOverdueRooms: calc.hasOverdueRooms,
    settlementMode: calc.settlementMode,
    checkoutPolicy: calc.checkoutPolicy,
    originalContractTotal: calc.originalContractTotal,
    actualStayTotal: calc.actualStayTotal,
    selectedSettlementTotal: calc.selectedSettlementTotal,
    customTotalAmount: calc.customTotalAmount,
    totalBookingDiscountReverted: calc.totalBookingDiscountReverted,
    activeRooms: calc.plans.map((p) => ({
      id: p.r.id,
      room_number: p.r.room_number,
      guest_name: p.r.guest_name,
      booked_nights: p.bookedNights,
      actual_nights: p.actualNights,
      actual_duration_label: p.actualDurationLabel,
      contract_value: p.contractValue,
      actual_value: p.actualValue,
      is_early: p.roomIsEarly,
      is_overdue: p.roomIsOverdue,
      overdue_nights: p.overdueNights,
      base_charge: p.baseCharge,
      kept_discount: p.keptBookingDiscount,
      discount_reverted: p.bookingDiscountReverted,
      effective_total: p.roomFinalTotal,
      paid: p.roomPaid,
      deposit: p.roomDeposit,
      deposit_applied: p.roomDepApplied,
      remaining: Math.max(0, p.roomNetDiff),
      refund_due: p.roomNetDiff < -0.005 ? roundMoney(Math.abs(p.roomNetDiff)) : 0
    })),
    activeGrandTotalBeforeAdj: calc.activeGrandTotalBeforeAdj,
    extraLateFee: calc.extraLateFee,
    extraDiscount: calc.extraDiscount,
    adjustedActiveTotal: calc.adjustedActiveTotal,
    activePaid: calc.activePaid,
    activeDeposit: calc.activeDeposit,
    depositAction: calc.depositAction,
    depositApplied: calc.depositApplied,
    depositRefunded: calc.depositRefunded,
    depositRetained: calc.depositRetained,
    netDueAtCheckout: calc.netDueAtCheckout,
    refundDueFromOverpayment: calc.refundDueFromOverpayment
  };
}

/**
 * Atomically check out all active rooms in a corporate group.
 * Handles:
 * - Daily early checkout (recalculated actual nights + strict rate reversion + overpayment refund)
 * - Monthly early checkout ('contract' default vs Admin 'actual' exception with reason)
 * - Late / overdue stays (accrued extra nights + late_checkout_fee payment classification)
 * - Checkout discounts (with mandatory reason)
 * - Deposit refund / apply / retain (per-room balanced)
 * - Cross-room credit rebalancing (zero-net internal transfer if one room is overpaid & another owes)
 * - Optional post-paid corporate credit checkout (`allowDeferredBalance: true`)
 */
function checkoutGroupReservation(groupId, {
  lateCheckoutFee = 0,
  discountAmount = 0,
  discountReason = '',
  depositAction = 'refund',
  depositReason = '',
  checkoutPolicy = null,
  checkoutPolicyReason = '',
  settlementMode = null,
  customTotalAmount = null,
  settlementReason = '',
  paymentMethod = 'نقداً',
  refundPaymentMethod = null,
  paidNow = null,
  allowDeferredBalance = false,
  userId = null
} = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const detail = getReservationGroupById(gid);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');

  const effectiveReason = String(settlementReason || checkoutPolicyReason || '').trim();
  const isRequestedCustom = settlementMode === 'custom' || checkoutPolicy === 'custom';
  if (isRequestedCustom) {
    if (customTotalAmount === null || customTotalAmount === undefined || customTotalAmount === '' || !Number.isFinite(Number(customTotalAmount)) || Number(customTotalAmount) < 0) {
      throw new Error('يرجى إدخال مبلغ تسوية مخصص صالح (صفراً أو أكبر).');
    }
    if (!effectiveReason) {
      throw new Error('سبب التسوية مطلوب عند تحديد مبلغ تسوية مخصص.');
    }
  }

  const calc = computeGroupRoomCheckoutPlans(detail, {
    lateCheckoutFee,
    discountAmount,
    depositAction,
    checkoutPolicy,
    settlementMode,
    customTotalAmount
  });

  if (calc.extraDiscount > 0 && !String(discountReason || '').trim()) {
    throw new Error('سبب الخصم مطلوب عند إضافة خصم عند المغادرة.');
  }
  if (calc.hasMonthlyEarlyCheckout && calc.settlementMode === 'actual' && !effectiveReason) {
    throw new Error('سبب الاستثناء مطلوب عند اختيار احتساب المدة الفعلية في المغادرة المبكرة للعقد الشهري.');
  }

  const payNowAmount = paidNow === null || paidNow === undefined || paidNow === ''
    ? (allowDeferredBalance ? 0 : calc.netDueAtCheckout)
    : roundMoney(paidNow);

  if (!Number.isFinite(payNowAmount) || payNowAmount < 0) {
    throw new Error('مبلغ السداد عند المغادرة غير صالح.');
  }
  if (calc.netDueAtCheckout <= 0.005 && payNowAmount > 0.005) {
    throw new Error('لا يوجد مبلغ مستحق للتحصيل عند المغادرة.');
  }
  if (roundMoney(payNowAmount - calc.netDueAtCheckout) > 0.005) {
    throw new Error(`المبلغ المدفوع (${payNowAmount} ريال) يتجاوز صافي المستحق (${calc.netDueAtCheckout} ريال).`);
  }
  if (!allowDeferredBalance && roundMoney(calc.netDueAtCheckout - payNowAmount) > 0.005) {
    throw new Error(
      `لا يمكن إتمام مغادرة المجموعة مع وجود رصيد متبقي (${roundMoney(calc.netDueAtCheckout - payNowAmount)} ريال). قم بتسديد المبلغ أو تفعيل خيار «مغادرة بالآجل على حساب العميل».`
    );
  }

  const method = paymentMethod || 'نقداً';
  const refundMethod = refundPaymentMethod || method;
  const todayStr = calc.todayStr;
  const cleanDiscReason = String(discountReason || '').trim();
  const cleanPolicyReason = effectiveReason;

  db.run('BEGIN TRANSACTION;');
  try {
    const roomStates = [];

    // 1. Apply deposit movements & update reservation checkout fields per room
    for (const p of calc.plans) {
      const r = p.r;
      let roomPaid = p.roomPaid;

      if (p.roomDeposit > 0) {
        if (depositAction === 'apply') {
          if (p.roomDepApplied > 0) {
            reservations.recordDepositMovement({
              reservationId: r.id,
              type: 'applied',
              amount: p.roomDepApplied,
              paymentMethod: 'من التأمين',
              userId,
              groupId: gid,
              reason: depositReason || `تطبيق التأمين على فاتورة مجموعة (${detail.group.group_code})`
            });
            const depReceipt = reservations.generateReceiptNumber(r.id);
            const depPayStmt = db.prepare(`
              INSERT INTO payments (
                receipt_number, reservation_id, amount, payment_method, payment_type,
                payment_date, user_id, notes
              ) VALUES (?, ?, ?, 'من التأمين', 'deposit_applied', datetime('now', 'localtime'), ?, ?)
            `);
            depPayStmt.run([depReceipt, r.id, p.roomDepApplied, userId ? parseInt(userId, 10) : null, `تسوية من التأمين (${detail.group.group_code})`]);
            depPayStmt.free();
            roomPaid = roundMoney(roomPaid + p.roomDepApplied);
          }
          if (p.roomDepRefunded > 0) {
            reservations.recordDepositMovement({
              reservationId: r.id,
              type: 'refunded',
              amount: p.roomDepRefunded,
              paymentMethod: refundMethod,
              userId,
              groupId: gid,
              reason: depositReason || `استرداد باقي التأمين عند مغادرة المجموعة (${detail.group.group_code})`
            });
          }
        } else if (depositAction === 'retain') {
          reservations.recordDepositMovement({
            reservationId: r.id,
            type: 'retained',
            amount: p.roomDepRetained,
            paymentMethod: method,
            userId,
            groupId: gid,
            reason: depositReason || `مصادرة التأمين عند مغادرة المجموعة (${detail.group.group_code})`
          });
        } else {
          reservations.recordDepositMovement({
            reservationId: r.id,
            type: 'refunded',
            amount: p.roomDepRefunded,
            paymentMethod: refundMethod,
            userId,
            groupId: gid,
            reason: depositReason || `استرداد التأمين عند مغادرة المجموعة (${detail.group.group_code})`
          });
        }
      }

      const nextDiscReason = p.appliedPolicy === 'custom'
        ? (p.roomFinalDiscount > 0 ? (cleanPolicyReason || 'تسوية مخصصة عند المغادرة') : '')
        : (p.keptBookingDiscount > 0
          ? [r.discount_reason, p.discShare > 0 ? cleanDiscReason : ''].filter(Boolean).join(' / ')
          : (p.discShare > 0 ? cleanDiscReason : ''));

      const shouldUpdateCheckOutDate = r.booking_type === 'عقد مفتوح' || p.roomIsEarly || p.roomIsOverdue;
      const finalCheckOutDate = shouldUpdateCheckOutDate ? todayStr : (r.check_out_date || todayStr);
      const bookedCheckOutToWrite = (p.roomIsEarly || p.roomIsOverdue) && p.bookedCheckOut
        ? (r.booked_check_out_date || p.bookedCheckOut)
        : (r.booked_check_out_date || null);

      const nextPayStatus = computeChildPaymentStatus(r.booking_type, p.roomFinalTotal, roomPaid, { isCompleted: true });
      const updRes = db.prepare(`
        UPDATE reservations
        SET total_price = ?,
            paid_amount = ?,
            payment_status = ?,
            discount_amount = ?,
            discount_reason = ?,
            late_checkout_fee = ?,
            original_calculated_charge = COALESCE(?, original_calculated_charge),
            checkout_policy = ?,
            checkout_policy_reason = ?,
            booked_check_out_date = ?,
            check_out_date = ?,
            status = 'مكتمل',
            checked_out_at = datetime('now', 'localtime')
        WHERE id = ?
      `);
      updRes.run([
        p.roomFinalTotal,
        roomPaid,
        nextPayStatus,
        p.roomFinalDiscount,
        nextDiscReason,
        p.roomFinalLateFee,
        p.appliedPolicy === 'custom' ? p.originalCalculatedCharge : null,
        p.appliedPolicy || null,
        (p.appliedPolicy === 'actual' || p.appliedPolicy === 'custom') ? (cleanPolicyReason || null) : null,
        bookedCheckOutToWrite,
        finalCheckOutDate,
        r.id
      ]);
      updRes.free();

      if (r.booking_type === 'حجز شهري' && typeof reservations.syncMonthlyStayPeriodAmounts === 'function') {
        const accommodationNet = Math.max(0, roundMoney(p.roomFinalTotal - p.roomFinalLateFee));
        reservations.syncMonthlyStayPeriodAmounts(r.id, accommodationNet, p.roomFinalDiscount);
      }

      const updRoom = db.prepare("UPDATE rooms SET status = 'تنظيف' WHERE id = ?");
      updRoom.run([r.room_id]);
      updRoom.free();

      roomStates.push({
        id: r.id,
        room_number: r.room_number,
        booking_type: r.booking_type,
        check_in_date: r.check_in_date,
        check_out_date: finalCheckOutDate,
        effectiveTotal: p.roomFinalTotal,
        currentPaid: roomPaid
      });
    }

    // 2. Cross-room zero-net internal rebalancing if one room is overpaid while a sibling owes money
    const overpaidRooms = roomStates.filter((s) => roundMoney(s.currentPaid - s.effectiveTotal) > 0.005);
    const underpaidRooms = roomStates.filter((s) => roundMoney(s.effectiveTotal - s.currentPaid) > 0.005);
    if (overpaidRooms.length > 0 && underpaidRooms.length > 0) {
      let oIdx = 0;
      let uIdx = 0;
      while (oIdx < overpaidRooms.length && uIdx < underpaidRooms.length) {
        const oRoom = overpaidRooms[oIdx];
        const uRoom = underpaidRooms[uIdx];
        const excess = roundMoney(oRoom.currentPaid - oRoom.effectiveTotal);
        const deficit = roundMoney(uRoom.effectiveTotal - uRoom.currentPaid);
        const shift = roundMoney(Math.min(excess, deficit));
        if (shift > 0.005) {
          const recOut = reservations.generateReceiptNumber(oRoom.id);
          const stmtOut = db.prepare(`
            INSERT INTO payments (receipt_number, reservation_id, amount, payment_method, payment_type, payment_date, user_id, notes)
            VALUES (?, ?, ?, 'تسوية داخلية', 'checkout_settlement', datetime('now', 'localtime'), ?, ?)
          `);
          stmtOut.run([recOut, oRoom.id, -shift, userId ? parseInt(userId, 10) : null, `تسوية رصيد داخلية إلى غرفة ${uRoom.room_number} (${detail.group.group_code})`]);
          stmtOut.free();

          const recIn = reservations.generateReceiptNumber(uRoom.id);
          const stmtIn = db.prepare(`
            INSERT INTO payments (receipt_number, reservation_id, amount, payment_method, payment_type, payment_date, user_id, notes)
            VALUES (?, ?, ?, 'تسوية داخلية', 'checkout_settlement', datetime('now', 'localtime'), ?, ?)
          `);
          stmtIn.run([recIn, uRoom.id, shift, userId ? parseInt(userId, 10) : null, `تسوية رصيد داخلية من غرفة ${oRoom.room_number} (${detail.group.group_code})`]);
          stmtIn.free();

          oRoom.currentPaid = roundMoney(oRoom.currentPaid - shift);
          uRoom.currentPaid = roundMoney(uRoom.currentPaid + shift);

          const u1 = db.prepare('UPDATE reservations SET paid_amount = ?, payment_status = ? WHERE id = ?');
          u1.run([oRoom.currentPaid, computeChildPaymentStatus(oRoom.booking_type, oRoom.effectiveTotal, oRoom.currentPaid, { isCompleted: true }), oRoom.id]);
          u1.free();
          const u2 = db.prepare('UPDATE reservations SET paid_amount = ?, payment_status = ? WHERE id = ?');
          u2.run([uRoom.currentPaid, computeChildPaymentStatus(uRoom.booking_type, uRoom.effectiveTotal, uRoom.currentPaid, { isCompleted: true }), uRoom.id]);
          u2.free();
        }
        if (roundMoney(oRoom.currentPaid - oRoom.effectiveTotal) <= 0.005) oIdx += 1;
        if (roundMoney(uRoom.effectiveTotal - uRoom.currentPaid) <= 0.005) uIdx += 1;
      }
    }

    // 3. Record Overpayment Refund (e.g., Early Checkout or Checkout Discount refund)
    let masterRefundReceipt = null;
    const refundedAmount = calc.refundDueFromOverpayment;
    if (refundedAmount > 0.005) {
      masterRefundReceipt = generateMasterReceiptNumber(gid);
      const refundNotes = `استرداد فائض مغادرة حجز متعدد الغرف (${detail.group.group_code})`;
      const mRefStmt = db.prepare(`
        INSERT INTO group_payments (
          master_receipt_number, group_id, amount, payment_method, payment_type,
          payment_date, user_id, notes
        ) VALUES (?, ?, ?, ?, 'refund', datetime('now', 'localtime'), ?, ?)
      `);
      mRefStmt.run([masterRefundReceipt, gid, -refundedAmount, refundMethod, userId ? parseInt(userId, 10) : null, refundNotes]);
      mRefStmt.free();
      const masterRefundId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

      for (const s of roomStates) {
        const roomExcess = roundMoney(s.currentPaid - s.effectiveTotal);
        if (roomExcess > 0.005) {
          const recNo = reservations.generateReceiptNumber(s.id);
          const pStmt = db.prepare(`
            INSERT INTO payments (
              receipt_number, reservation_id, group_payment_id, amount, payment_method,
              payment_type, payment_date, user_id, notes
            ) VALUES (?, ?, ?, ?, ?, 'refund', datetime('now', 'localtime'), ?, ?)
          `);
          pStmt.run([recNo, s.id, masterRefundId, -roomExcess, refundMethod, userId ? parseInt(userId, 10) : null, `${refundNotes} [${masterRefundReceipt}]`]);
          pStmt.free();

          s.currentPaid = roundMoney(s.currentPaid - roomExcess);
          const upd = db.prepare('UPDATE reservations SET paid_amount = ?, payment_status = ? WHERE id = ?');
          upd.run([s.currentPaid, computeChildPaymentStatus(s.booking_type, s.effectiveTotal, s.currentPaid, { isCompleted: true }), s.id]);
          upd.free();
        }
      }
    }

    // 4. Record Final Checkout Collection (splitting late_checkout_fee for Shift Audit accuracy!)
    let masterPayment = null;
    let lateFeeReceipt = null;
    if (payNowAmount > 0.005) {
      const lateFeeCollected = calc.extraLateFee > 0 ? roundMoney(Math.min(payNowAmount, calc.extraLateFee)) : 0;
      const stayCollected = roundMoney(payNowAmount - lateFeeCollected);

      if (stayCollected > 0.005) {
        masterPayment = recordMasterGroupPaymentInTx({
          groupId: gid,
          groupCode: detail.group.group_code,
          amount: stayCollected,
          paymentMethod: method,
          paymentType: 'checkout_settlement',
          userId,
          notes: `تسوية مغادرة حجز متعدد الغرف (${detail.group.group_code})`,
          childTargets: roomStates,
          bookingType: detail.group.booking_type
        });
        for (const cr of masterPayment.childReceipts) {
          const st = roomStates.find((x) => x.id === cr.reservationId);
          if (st) st.currentPaid = cr.newPaidAmount;
        }
      }

      if (lateFeeCollected > 0.005) {
        lateFeeReceipt = recordMasterGroupPaymentInTx({
          groupId: gid,
          groupCode: detail.group.group_code,
          amount: lateFeeCollected,
          paymentMethod: method,
          paymentType: 'late_checkout_fee',
          userId,
          notes: `رسوم مغادرة متأخرة لحجز متعدد الغرف (${detail.group.group_code})`,
          childTargets: roomStates,
          bookingType: detail.group.booking_type
        });
      }
    }

    // 5. Sync group master status and checkout date bounds
    const bounds = queryOne(`
      SELECT MAX(NULLIF(check_out_date, '')) AS max_out
      FROM reservations WHERE group_id = ? AND status != 'ملغي'
    `, [gid]);
    if (bounds?.max_out) {
      const gUpd = db.prepare('UPDATE reservation_groups SET check_out_date = ? WHERE id = ?');
      gUpd.run([bounds.max_out, gid]);
      gUpd.free();
    }
    const nextGroupStatus = reservations.syncGroupStatus(gid);

    db.run('COMMIT;');
    saveToFile();

    const updated = getReservationGroupById(gid);
    return {
      success: true,
      groupId: gid,
      groupCode: detail.group.group_code,
      status: nextGroupStatus,
      checkoutDate: todayStr,
      checkedOutRoomsCount: calc.plans.length,
      hasEarlyCheckout: calc.hasEarlyCheckout,
      hasOverdueRooms: calc.hasOverdueRooms,
      settlementMode: calc.settlementMode,
      checkoutPolicy: calc.checkoutPolicy,
      originalContractTotal: calc.originalContractTotal,
      totalBookingDiscountReverted: calc.totalBookingDiscountReverted,
      adjustedActiveTotal: calc.adjustedActiveTotal,
      paidNow: payNowAmount,
      refundedAmount,
      depositApplied: calc.depositApplied,
      depositRefunded: calc.depositRefunded,
      depositRetained: calc.depositRetained,
      masterReceiptNumber: masterPayment ? masterPayment.masterReceiptNumber : (lateFeeReceipt ? lateFeeReceipt.masterReceiptNumber : null),
      lateFeeReceiptNumber: lateFeeReceipt ? lateFeeReceipt.masterReceiptNumber : null,
      masterRefundReceipt,
      remainingBalance: updated.financials.remainingBalance,
      deferredBalance: allowDeferredBalance ? updated.financials.remainingBalance : 0
    };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

function resolveGroupExtendPlan(detail, {
  newCheckOutDate = '',
  extendMonths = null
} = {}) {
  if (!detail) throw new Error('حجز المجموعة غير موجود.');
  if (detail.group.booking_type === 'عقد مفتوح' || detail.group.booking_type === 'استخدام يومي') {
    throw new Error('لا ينطبق التمديد الجماعي على العقود المفتوحة أو الاستخدام اليومي.');
  }

  const activeRooms = detail.rooms.filter((r) => r.status === 'مؤكد');
  if (activeRooms.length === 0) {
    throw new Error('لا توجد غرف نشطة في المجموعة للتمديد.');
  }

  const todayStr = getCurrentBusinessDate();
  const isIsoDate = (val) => /^\d{4}-\d{2}-\d{2}$/.test(String(val || '').trim().slice(0, 10));
  const normalizeIso = (val) => {
    const s = String(val || '').trim().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  };

  // Resiliently resolve current group checkout date (fallback to MAX(active rooms' check_out_date) if group date is blank)
  const roomOutDates = activeRooms.map((r) => normalizeIso(r.check_out_date)).filter(Boolean).sort();
  const maxRoomOut = roomOutDates.length > 0 ? roomOutDates[roomOutDates.length - 1] : '';
  const prevGroupEnd = normalizeIso(detail.group.check_out_date) || maxRoomOut;

  const isMonthlyGroup = detail.group.booking_type === 'حجز شهري';
  const parsedExtendMonths = (extendMonths !== null && extendMonths !== undefined && extendMonths !== '')
    ? parseInt(extendMonths, 10)
    : null;
  const isMonthPackageExtension = isMonthlyGroup && Number.isInteger(parsedExtendMonths) && parsedExtendMonths > 0;

  let cleanNewOut = normalizeIso(newCheckOutDate);
  if (isMonthPackageExtension) {
    if (!prevGroupEnd) {
      throw new Error('تعذر تحديد تاريخ نهاية الفترة الحالية للتمديد الشهري.');
    }
    cleanNewOut = reservations.getCalendarMonthCheckOut(prevGroupEnd, parsedExtendMonths);
  }
  if (!isIsoDate(cleanNewOut)) {
    throw new Error('تاريخ المغادرة الجديد غير صالح.');
  }

  let totalAddedCost = 0;
  let cycleStartDate = null;
  let maxNewOutDate = cleanNewOut;
  let totalExtraNightsRef = 0;
  const roomPlans = [];

  for (const r of activeRooms) {
    const oldOut = normalizeIso(r.check_out_date) || prevGroupEnd;
    if (!oldOut) {
      throw new Error(`تعذر تحديد تاريخ المغادرة الحالي للغرفة ${r.room_number}.`);
    }
    const roomNewOut = isMonthPackageExtension
      ? reservations.getCalendarMonthCheckOut(oldOut, parsedExtendMonths)
      : cleanNewOut;

    if (!isIsoDate(roomNewOut) || roomNewOut <= oldOut) {
      throw new Error(`تاريخ التمديد (${roomNewOut || cleanNewOut}) يجب أن يكون بعد تاريخ المغادرة الحالي للغرفة ${r.room_number} (${oldOut}).`);
    }
    if (!cycleStartDate || oldOut < cycleStartDate) cycleStartDate = oldOut;
    if (roomNewOut > maxNewOutDate) maxNewOutDate = roomNewOut;

    const roomRow = queryOne('SELECT id, room_number, status, price_per_night, monthly_price FROM rooms WHERE id = ?', [r.room_id]);
    assertRoomAvailableForRange(roomRow, r.booking_type, r.check_in_date, roomNewOut, todayStr, r.id);

    const extraNights = Math.max(1, reservations.countNights(oldOut, roomNewOut));
    totalExtraNightsRef = Math.max(totalExtraNightsRef, extraNights);
    let addedCost = 0;
    let rateForSnapshot = 0;
    let nextMonthsCount = r.monthly_months_count || 1;
    let nextMonthlyExtAmt = roundMoney(r.monthly_extension_amount || 0);

    if (isMonthPackageExtension) {
      const monthlyRate = roundMoney(r.monthly_rate_snapshot || r.monthly_price || 0);
      if (monthlyRate <= 0) {
        throw new Error(`لم يتم تحديد السعر الشهري للغرفة (${r.room_number}).`);
      }
      rateForSnapshot = monthlyRate;
      addedCost = roundMoney(monthlyRate * parsedExtendMonths);
      nextMonthsCount = (r.monthly_months_count || 1) + parsedExtendMonths;
    } else {
      const nightlyRate = r.booking_type === 'حجز شهري'
        ? roundMoney(r.custom_nightly_price || r.price_per_night || ((r.monthly_rate_snapshot || r.monthly_price || 0) / 30))
        : roundMoney(r.custom_nightly_price || r.price_per_night || 0);
      rateForSnapshot = nightlyRate;
      addedCost = roundMoney(extraNights * nightlyRate);
      if (r.booking_type === 'حجز شهري') {
        nextMonthlyExtAmt = roundMoney(nextMonthlyExtAmt + addedCost);
      }
    }

    const nextTotal = roundMoney((r.total_price || 0) + addedCost);
    totalAddedCost = roundMoney(totalAddedCost + addedCost);

    roomPlans.push({
      r,
      oldOut,
      roomNewOut,
      extraNights,
      addedCost,
      rateForSnapshot,
      nextMonthsCount,
      nextMonthlyExtAmt,
      nextTotal
    });
  }

  let extraDurationLabel = '';
  if (isMonthPackageExtension) {
    extraDurationLabel = parsedExtendMonths === 1
      ? `شهر واحد (${totalExtraNightsRef} ليلة)`
      : (parsedExtendMonths === 2
        ? `شهران (${totalExtraNightsRef} ليلة)`
        : `${parsedExtendMonths} أشهر (${totalExtraNightsRef} ليلة)`);
  } else {
    extraDurationLabel = totalExtraNightsRef === 1
      ? 'ليلة واحدة'
      : (totalExtraNightsRef === 2 ? 'ليلتان' : `${totalExtraNightsRef} ليالٍ`);
  }

  const previousGroupTotal = roundMoney(
    detail.rooms
      .filter((r) => r.status !== 'ملغي')
      .reduce((sum, r) => sum + roundMoney(r.total_price || 0), 0)
  );
  const newGroupTotal = roundMoney(previousGroupTotal + totalAddedCost);
  const totalPaid = roundMoney(detail.financials?.totalPaid || 0);
  const remainingAfterExtend = roundMoney(Math.max(0, newGroupTotal - totalPaid));

  return {
    todayStr,
    isMonthlyGroup,
    isMonthPackageExtension,
    parsedExtendMonths,
    currentCheckOutDate: prevGroupEnd,
    newCheckOutDate: maxNewOutDate,
    cycleStartDate: cycleStartDate || prevGroupEnd,
    extendedRoomsCount: activeRooms.length,
    extraNights: totalExtraNightsRef,
    extraDurationLabel,
    totalAddedCost,
    previousGroupTotal,
    newGroupTotal,
    totalPaid,
    remainingAfterExtend,
    roomPlans
  };
}

/**
 * Read-only preview of extending all active rooms in a corporate group.
 */
function previewGroupExtend({
  groupId,
  newCheckOutDate = '',
  extendMonths = null
} = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const detail = getReservationGroupById(gid);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');

  const plan = resolveGroupExtendPlan(detail, { newCheckOutDate, extendMonths });
  return {
    groupId: gid,
    groupCode: detail.group.group_code,
    primaryGuestId: detail.primaryGuest?.id || null,
    guestName: detail.primaryGuest?.name || '',
    bookingType: detail.group.booking_type,
    currentCheckOutDate: plan.currentCheckOutDate,
    newCheckOutDate: plan.newCheckOutDate,
    extendedRoomsCount: plan.extendedRoomsCount,
    extraNights: plan.extraNights,
    extraDurationLabel: plan.extraDurationLabel,
    isMonthPackageExtension: plan.isMonthPackageExtension,
    extendMonths: plan.isMonthPackageExtension ? plan.parsedExtendMonths : 0,
    totalAddedCost: plan.totalAddedCost,
    previousGroupTotal: plan.previousGroupTotal,
    newGroupTotal: plan.newGroupTotal,
    totalPaid: plan.totalPaid,
    remainingAfterExtend: plan.remainingAfterExtend,
    rooms: plan.roomPlans.map((rp) => ({
      reservationId: rp.r.id,
      roomNumber: rp.r.room_number,
      oldCheckOutDate: rp.oldOut,
      newCheckOutDate: rp.roomNewOut,
      extraNights: rp.extraNights,
      addedCost: rp.addedCost,
      newTotal: rp.nextTotal
    }))
  };
}

/**
 * Extend all active rooms in a corporate group atomically to a new check-out date.
 */
function extendGroupReservation({
  groupId,
  newCheckOutDate = '',
  extendMonths = null,
  additionalPaidAmount = 0,
  paymentMethod = 'نقداً',
  userId = null,
  notes = ''
} = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const detail = getReservationGroupById(gid);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');

  const payAdd = roundMoney(additionalPaidAmount || 0);
  if (!Number.isFinite(payAdd) || payAdd < 0) {
    throw new Error('المبلغ الإضافي المدفوع غير صالح.');
  }

  db.run('BEGIN TRANSACTION;');
  try {
    const plan = resolveGroupExtendPlan(detail, { newCheckOutDate, extendMonths });
    const extendedTargets = [];
    const cycleRoomsSnapshot = [];

    for (const rp of plan.roomPlans) {
      const r = rp.r;
      const nextPayStatus = computeChildPaymentStatus(r.booking_type, rp.nextTotal, r.ledger_paid_amount);

      const upd = db.prepare(`
        UPDATE reservations
        SET check_out_date = ?, total_price = ?, payment_status = ?,
            monthly_months_count = ?, monthly_extension_amount = ?
        WHERE id = ?
      `);
      upd.run([rp.roomNewOut, rp.nextTotal, nextPayStatus, rp.nextMonthsCount, rp.nextMonthlyExtAmt, r.id]);
      upd.free();

      let newMonthlyPeriodIds = [];
      if (r.booking_type === 'حجز شهري' && typeof reservations.createMonthlyExtensionPeriods === 'function') {
        newMonthlyPeriodIds = reservations.createMonthlyExtensionPeriods({
          reservationId: r.id,
          oldCheckOutDate: rp.oldOut,
          newCheckOutDate: rp.roomNewOut,
          monthlyRate: roundMoney(r.monthly_rate_snapshot || r.monthly_price || 0),
          nightlyRate: plan.isMonthPackageExtension
            ? roundMoney(r.custom_nightly_price || r.price_per_night || ((r.monthly_rate_snapshot || r.monthly_price || 0) / 30))
            : rp.rateForSnapshot,
          discountPerMonth: 0,
          fullMonths: plan.isMonthPackageExtension ? plan.parsedExtendMonths : 0,
          partialNights: plan.isMonthPackageExtension ? 0 : rp.extraNights
        });
      }

      extendedTargets.push({
        id: r.id,
        room_number: r.room_number,
        booking_type: r.booking_type,
        check_in_date: r.check_in_date,
        check_out_date: rp.roomNewOut,
        effectiveTotal: rp.nextTotal,
        currentPaid: r.ledger_paid_amount,
        monthlyPeriodIds: newMonthlyPeriodIds
      });
      cycleRoomsSnapshot.push({
        reservationId: r.id,
        roomNumber: r.room_number,
        roomType: r.room_type,
        guestName: r.guest_name,
        rate: rp.rateForSnapshot,
        monthsCount: plan.isMonthPackageExtension ? plan.parsedExtendMonths : 0,
        nights: rp.extraNights,
        checkInDate: rp.oldOut,
        checkOutDate: rp.roomNewOut,
        grossAmount: rp.addedCost,
        discountAmount: 0,
        netAmount: rp.addedCost
      });
    }

    const totalRemainingAfterExtend = roundMoney(
      extendedTargets.reduce((sum, t) => sum + Math.max(0, roundMoney(t.effectiveTotal - t.currentPaid)), 0)
    );
    if (roundMoney(payAdd - totalRemainingAfterExtend) > 0.005) {
      throw new Error(`المبلغ المدفوع (${payAdd} ريال) يتجاوز إجمالي المتبقي بعد التمديد (${totalRemainingAfterExtend} ريال).`);
    }

    const grpUpd = db.prepare('UPDATE reservation_groups SET check_out_date = ? WHERE id = ?');
    grpUpd.run([plan.newCheckOutDate, gid]);
    grpUpd.free();

    // Insert a dedicated billing cycle row for this extension so each separate month/extension gets its own receipt tab!
    const prevCycleStats = queryOne('SELECT COALESCE(MAX(cycle_index), 0) AS max_idx, COALESCE(SUM(months_count), 0) AS sum_months FROM group_billing_cycles WHERE group_id = ?', [gid]);
    const nextCycleIndex = Number(prevCycleStats?.max_idx || 0) + 1;
    const prevMonthsSum = Number(prevCycleStats?.sum_months || 0);
    let extTitle = `تمديد ${nextCycleIndex - 1}`;
    if (plan.isMonthPackageExtension) {
      if (plan.parsedExtendMonths === 1) {
        extTitle = `الشهر ${prevMonthsSum + 1}`;
      } else if (plan.parsedExtendMonths === 2) {
        extTitle = `تمديد شهرين (الشهر ${prevMonthsSum + 1} - ${prevMonthsSum + 2})`;
      } else {
        extTitle = `تمديد ${plan.parsedExtendMonths} أشهر`;
      }
    }
    const extCycleStmt = db.prepare(`
      INSERT INTO group_billing_cycles (
        group_id, cycle_index, cycle_kind, title, start_date, end_date,
        months_count, gross_amount, discount_amount, net_amount, rooms_snapshot_json
      ) VALUES (?, ?, 'extension', ?, ?, ?, ?, ?, 0, ?, ?)
    `);
    extCycleStmt.run([
      gid,
      nextCycleIndex,
      extTitle,
      plan.cycleStartDate,
      plan.newCheckOutDate,
      plan.isMonthPackageExtension ? plan.parsedExtendMonths : 0,
      plan.totalAddedCost,
      plan.totalAddedCost,
      JSON.stringify(cycleRoomsSnapshot)
    ]);
    extCycleStmt.free();
    const extCycleId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);

    let masterPayment = null;
    if (payAdd > 0) {
      masterPayment = recordMasterGroupPaymentInTx({
        groupId: gid,
        groupCode: detail.group.group_code,
        amount: payAdd,
        paymentMethod,
        paymentType: 'extension_payment',
        userId,
        notes: notes || `دفعة تمديد حجز متعدد الغرف (${detail.group.group_code}) - ${extTitle}`,
        childTargets: extendedTargets,
        bookingType: detail.group.booking_type,
        cycleId: extCycleId
      });
    }

    db.run('COMMIT;');
    saveToFile();

    return {
      success: true,
      groupId: gid,
      cycleId: extCycleId,
      cycleIndex: nextCycleIndex,
      cycleTitle: extTitle,
      newCheckOutDate: plan.newCheckOutDate,
      extendedRoomsCount: plan.extendedRoomsCount,
      extraDurationLabel: plan.extraDurationLabel,
      totalAddedCost: plan.totalAddedCost,
      paidAmount: payAdd,
      masterReceiptNumber: masterPayment ? masterPayment.masterReceiptNumber : null
    };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

/**
 * Cancel all remaining active rooms in a corporate group atomically,
 * refunding net collected payments (via master negative group_payment + child refund rows)
 * and releasing held deposits and rooms.
 */
function cancelGroupReservation({
  groupId,
  userId = null,
  refundPaymentMethod = null,
  reason = ''
} = {}) {
  const gid = parseInt(groupId, 10);
  if (!Number.isInteger(gid) || gid <= 0) throw new Error('معرف المجموعة غير صالح.');

  const detail = getReservationGroupById(gid);
  if (!detail) throw new Error('حجز المجموعة غير موجود.');

  const activeRooms = detail.rooms.filter((r) => r.status === 'مؤكد');
  if (activeRooms.length === 0) {
    throw new Error('لا توجد غرف نشطة قابلة للإلغاء في هذه المجموعة.');
  }

  const todayStr = getCurrentBusinessDate();
  const startedInPast = activeRooms.filter((r) => r.check_in_date && r.check_in_date < todayStr);
  if (startedInPast.length > 0) {
    throw new Error('لا يمكن إلغاء حجز مجموعة بدأت إقامتها في يوم سابق. يرجى استخدام خيار «مغادرة المجموعة» لإتمام التسوية.');
  }

  db.run('BEGIN TRANSACTION;');
  try {
    const totalNetPaidActive = roundMoney(activeRooms.reduce((sum, r) => sum + Math.max(0, r.ledger_paid_amount), 0));
    const method = refundPaymentMethod || activeRooms[0].payment_method || 'نقداً';
    const cancelNotes = String(reason || '').trim() || `استرداد إلغاء حجز متعدد الغرف (${detail.group.group_code})`;

    let masterRefundId = null;
    let masterRefundReceipt = null;
    if (totalNetPaidActive > 0) {
      masterRefundReceipt = generateMasterReceiptNumber(gid);
      const mStmt = db.prepare(`
        INSERT INTO group_payments (
          master_receipt_number, group_id, amount, payment_method, payment_type,
          payment_date, user_id, notes
        ) VALUES (?, ?, ?, ?, 'refund', datetime('now', 'localtime'), ?, ?)
      `);
      mStmt.run([masterRefundReceipt, gid, -totalNetPaidActive, method, userId ? parseInt(userId, 10) : null, cancelNotes]);
      mStmt.free();
      masterRefundId = Number(queryOne('SELECT last_insert_rowid() AS id')?.id || 0);
    }

    let totalDepositsRefunded = 0;

    for (const r of activeRooms) {
      const paid = roundMoney(Math.max(0, r.ledger_paid_amount));
      if (paid > 0) {
        const recNo = reservations.generateReceiptNumber(r.id);
        const pStmt = db.prepare(`
          INSERT INTO payments (
            receipt_number, reservation_id, group_payment_id, amount, payment_method,
            payment_type, payment_date, user_id, notes
          ) VALUES (?, ?, ?, ?, ?, 'refund', datetime('now', 'localtime'), ?, ?)
        `);
        pStmt.run([recNo, r.id, masterRefundId, -paid, method, userId ? parseInt(userId, 10) : null, `${cancelNotes} [${masterRefundReceipt}]`]);
        pStmt.free();
      }

      const dep = roundMoney(Math.max(0, r.deposit_ledger_balance));
      if (dep > 0) {
        reservations.recordDepositMovement({
          reservationId: r.id,
          type: 'refunded',
          amount: dep,
          paymentMethod: method,
          userId,
          groupId: gid,
          reason: cancelNotes
        });
        totalDepositsRefunded = roundMoney(totalDepositsRefunded + dep);
      }

      const updRes = db.prepare(`
        UPDATE reservations
        SET status = 'ملغي', total_price = 0, paid_amount = 0, payment_status = 'ملغي'
        WHERE id = ?
      `);
      updRes.run([r.id]);
      updRes.free();

      // Restore room status accurately
      const otherActive = queryOne(`
        SELECT id FROM reservations
        WHERE room_id = ? AND status = 'مؤكد' AND id != ? AND check_in_date <= ?
        LIMIT 1
      `, [r.room_id, r.id, todayStr]);
      let nextRoomStatus = 'متاحة';
      if (otherActive) {
        nextRoomStatus = 'مشغولة';
      } else {
        const futureBooking = queryOne(`
          SELECT id FROM reservations
          WHERE room_id = ? AND status = 'مؤكد' AND id != ? AND check_in_date > ?
          LIMIT 1
        `, [r.room_id, r.id, todayStr]);
        if (futureBooking) nextRoomStatus = 'محجوزة';
      }
      const updRoom = db.prepare('UPDATE rooms SET status = ? WHERE id = ?');
      updRoom.run([nextRoomStatus, r.room_id]);
      updRoom.free();
    }

    const nextGroupStatus = reservations.syncGroupStatus(gid);

    db.run('COMMIT;');
    saveToFile();

    return {
      success: true,
      groupId: gid,
      status: nextGroupStatus,
      cancelledRoomsCount: activeRooms.length,
      refundedAmount: totalNetPaidActive,
      refundedDeposits: totalDepositsRefunded,
      masterRefundReceipt
    };
  } catch (err) {
    try { db.run('ROLLBACK;'); } catch (_) {}
    throw err;
  }
}

module.exports = {
  distributeAmountAcrossItems,
  createGroupReservation,
  addRoomsToGroup,
  getAllReservationGroups,
  getReservationGroupById,
  getGroupInvoiceData,
  addGroupPayment,
  previewGroupCheckout,
  checkoutGroupReservation,
  previewGroupExtend,
  extendGroupReservation,
  cancelGroupReservation
};
