/**
 * نظام ريحانة للوحدات السكنية (Rayhana Suites ERP)
 * Unified Customer Account Statements Engine (Single-Room & Multi-Room Groups)
 *
 * Produces zero-drift chronological Statements of Account for ANY customer/guest:
 * - Seamlessly combines the customer's individual single-room reservations (#ID / REC-...)
 *   AND their owned multi-room group reservations (GRP-... / GREC-...) with ZERO double-counting
 * - Isolates occupant stays inside another host's multi-room booking by default
 * - Date-range filtering (startDate .. endDate) + Opening Balance carry-forward
 * - Running balance after every financial movement (0.00 halala exactness)
 * - Separated held security deposit balance (never mixed into stay revenue)
 */

const { queryAll, queryOne, getCurrentBusinessDate, roundMoney } = require('./connection');
const reservations = require('./reservations');
const reservationGroups = require('./reservation-groups');

function normalizeIsoDate(val) {
  const s = String(val || '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function normalizeDateRange(startDate, endDate) {
  let s = normalizeIsoDate(startDate);
  let e = normalizeIsoDate(endDate);
  if (s && e && s > e) {
    const tmp = s;
    s = e;
    e = tmp;
  }
  return { startDate: s, endDate: e };
}

function sortRoomNumbersNaturally(arr) {
  return Array.from(new Set((arr || []).filter(Boolean).map(String))).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function overlapsDateRange(itemStart, itemEnd, filterStart, filterEnd) {
  if (!filterStart && !filterEnd) return true;
  const s = normalizeIsoDate(itemStart);
  const e = normalizeIsoDate(itemEnd) || s;
  if (!s) return true;
  if (filterStart && e && e < filterStart) return false;
  if (filterEnd && s > filterEnd) return false;
  return true;
}

/**
 * Pure accounting ledger engine.
 * Guarantees mathematically:
 *   closingBalance === openingBalance + periodDebits - periodCredits
 *   closingBalance === openingBalance + periodCharges - (periodPayments - periodRefunds)
 */
function buildStatementLedger({ rawEntries, startDate, endDate }) {
  const sorted = [...rawEntries].sort((a, b) => {
    const da = String(a.date || '');
    const db = String(b.date || '');
    if (da !== db) return da.localeCompare(db);
    if ((a.sortOrder || 0) !== (b.sortOrder || 0)) return (a.sortOrder || 0) - (b.sortOrder || 0);
    return (a.idKey || 0) - (b.idKey || 0);
  });

  const datedEntries = sorted.filter((e) => normalizeIsoDate(e.date));
  const allTimeFirstDate = datedEntries.length > 0 ? datedEntries[0].date : null;
  const allTimeLastDate = datedEntries.length > 0 ? datedEntries[datedEntries.length - 1].date : null;

  let openingBalance = 0;
  let prePeriodCount = 0;
  const inPeriodRaw = [];

  for (const entry of sorted) {
    const d = normalizeIsoDate(entry.date);
    if (startDate && d && d < startDate) {
      openingBalance = roundMoney(openingBalance + roundMoney(entry.debit || 0) - roundMoney(entry.credit || 0));
      prePeriodCount += 1;
      continue;
    }
    if (endDate && d && d > endDate) {
      continue;
    }
    inPeriodRaw.push(entry);
  }

  let periodCharges = 0;
  let periodPayments = 0;
  let periodRefunds = 0;
  let periodDebits = 0;
  let periodCredits = 0;
  let paymentsCount = 0;
  let refundsCount = 0;

  let running = openingBalance;
  const ledgerEntries = [];

  if (startDate && (prePeriodCount > 0 || Math.abs(openingBalance) > 0.005)) {
    ledgerEntries.push({
      isOpeningRow: true,
      date: startDate,
      ref: '—',
      entryType: 'opening',
      entryTypeLabel: 'رصيد افتتاحي',
      description: `رصيد مرحّل من الحركات السابقة قبل ${startDate}`,
      paymentMethod: '',
      debit: null,
      credit: null,
      runningBalance: openingBalance,
      sourceGroupId: null,
      sourceReservationId: null
    });
  }

  for (const item of inPeriodRaw) {
    const debit = roundMoney(item.debit || 0);
    const credit = roundMoney(item.credit || 0);
    running = roundMoney(running + debit - credit);

    periodDebits = roundMoney(periodDebits + debit);
    periodCredits = roundMoney(periodCredits + credit);

    if (item.isCharge) {
      periodCharges = roundMoney(periodCharges + debit - credit);
    }
    if (item.isPayment) {
      periodPayments = roundMoney(periodPayments + credit);
      paymentsCount += 1;
    }
    if (item.isRefund) {
      periodRefunds = roundMoney(periodRefunds + debit);
      refundsCount += 1;
    }

    ledgerEntries.push({
      isOpeningRow: false,
      date: item.date || '',
      ref: item.ref || '—',
      entryType: item.entryType || 'booking',
      entryTypeLabel: item.entryTypeLabel || '',
      description: item.description || '',
      paymentMethod: item.paymentMethod || '',
      debit,
      credit,
      runningBalance: running,
      sourceGroupId: item.sourceGroupId || null,
      sourceReservationId: item.sourceReservationId || null
    });
  }

  const netPaidInPeriod = roundMoney(periodPayments - periodRefunds);
  const closingBalance = roundMoney(openingBalance + periodDebits - periodCredits);

  return {
    allTimeRange: {
      firstDate: allTimeFirstDate,
      lastDate: allTimeLastDate
    },
    openingBalance,
    periodCharges,
    periodPayments,
    periodRefunds,
    netPaidInPeriod,
    periodDebits,
    periodCredits,
    closingBalance,
    paymentsCount,
    refundsCount,
    ledgerEntries
  };
}

/**
 * Full Unified Statement of Account for a Customer / Guest
 * (combines all single-room stays + all owned multi-room group stays with zero double-counting).
 */
function getGuestAccountStatement(guestId, {
  startDate = null,
  endDate = null,
  includeCancelled = false,
  includeOtherGroupStays = false,
  includeCorporateStays = false
} = {}) {
  const gid = parseInt(guestId, 10);
  if (!Number.isInteger(gid) || gid <= 0) {
    throw new Error('معرف النزيل غير صالح.');
  }

  const guest = queryOne('SELECT * FROM guests WHERE id = ?', [gid]);
  if (!guest) {
    throw new Error('النزيل غير موجود في قاعدة البيانات.');
  }

  const showOtherGroupStays = Boolean(includeOtherGroupStays || includeCorporateStays);
  const range = normalizeDateRange(startDate, endDate);
  const todayStr = getCurrentBusinessDate();

  const rawEntries = [];
  const allBookings = [];
  let cancelledCount = 0;
  let heldDepositBalance = 0;

  // -------------------------------------------------------------------------
  // 1. Owned Multi-Room Group Reservations (reservation_groups.primary_guest_id = gid)
  // -------------------------------------------------------------------------
  const ownedGroupRows = queryAll(
    'SELECT id FROM reservation_groups WHERE primary_guest_id = ? ORDER BY check_in_date ASC, id ASC',
    [gid]
  );
  const ownedGroupIds = new Set(ownedGroupRows.map((g) => Number(g.id)));

  for (const row of ownedGroupRows) {
    const detail = reservationGroups.getReservationGroupById(row.id);
    if (!detail) continue;

    const { group, rooms, billingCycles, groupPayments, individualPayments, financials } = detail;
    const isCancelled = group.status === 'ملغي';
    const hasResidualCash = Math.abs(roundMoney(financials.totalPaid || 0)) > 0.005;

    if (isCancelled) {
      cancelledCount += 1;
      if (!includeCancelled && !hasResidualCash) {
        continue;
      }
    }

    heldDepositBalance = roundMoney(heldDepositBalance + roundMoney(financials.totalDeposit || 0));

    const roomNumbersArr = sortRoomNumbersNaturally(rooms.map((r) => r.room_number));
    const roomNumbersStr = roomNumbersArr.join('، ');
    const groupDefaultDate = normalizeIsoDate(group.check_in_date)
      || normalizeIsoDate(group.created_business_date)
      || todayStr;

    let groupHasEntryInRange = false;
    const markIfInRange = (isoDate) => {
      const d = normalizeIsoDate(isoDate);
      if (!range.startDate && !range.endDate) {
        groupHasEntryInRange = true;
        return;
      }
      if (!d) return;
      if (range.startDate && d < range.startDate) return;
      if (range.endDate && d > range.endDate) return;
      groupHasEntryInRange = true;
    };

    // 1a. Charges (Debits) from reconciled billing cycles (exact SUM === grandTotal)
    const grandTotal = isCancelled ? 0 : roundMoney(financials.grandTotal || 0);
    let emittedChargeSum = 0;

    if (!isCancelled && Array.isArray(billingCycles) && billingCycles.length > 0) {
      for (const cycle of billingCycles) {
        const netAmt = roundMoney(cycle.netAmount || 0);
        if (Math.abs(netAmt) <= 0.005 && billingCycles.length > 1) continue;
        const cycleDate = normalizeIsoDate(cycle.startDate) || groupDefaultDate;
        const cycleRooms = Array.isArray(cycle.rooms) && cycle.rooms.length > 0
          ? sortRoomNumbersNaturally(cycle.rooms.map((rm) => rm.roomNumber)).join('، ')
          : roomNumbersStr;
        const cycleRoomCount = Array.isArray(cycle.rooms) && cycle.rooms.length > 0
          ? cycle.rooms.length
          : rooms.length;
        const isExt = cycle.cycleKind === 'extension';
        const periodTag = cycle.startDate && cycle.endDate ? ` (${cycle.startDate} ← ${cycle.endDate})` : '';
        const desc = `${isExt ? 'تمديد' : 'حجز متعدد الغرف'} (${group.booking_type || 'عادي'}) — ${cycle.title || (isExt ? 'تمديد' : 'الفترة الأساسية')} — ${cycleRoomCount} غرف (${cycleRooms})${periodTag}`;

        markIfInRange(cycleDate);
        rawEntries.push({
          date: cycleDate,
          sortOrder: isExt ? 15 : 10,
          idKey: (group.id * 10000) + (cycle.cycleIndex || 1),
          ref: group.group_code,
          entryType: isExt ? 'extension' : 'booking',
          entryTypeLabel: isExt ? 'تمديد' : 'حجز متعدد الغرف',
          description: desc,
          paymentMethod: '',
          debit: netAmt >= 0 ? netAmt : 0,
          credit: netAmt < 0 ? Math.abs(netAmt) : 0,
          isCharge: true,
          isPayment: false,
          isRefund: false,
          sourceGroupId: group.id,
          sourceReservationId: null
        });
        emittedChargeSum = roundMoney(emittedChargeSum + netAmt);
      }
    } else if (!isCancelled) {
      markIfInRange(groupDefaultDate);
      rawEntries.push({
        date: groupDefaultDate,
        sortOrder: 10,
        idKey: group.id * 10000,
        ref: group.group_code,
        entryType: 'booking',
        entryTypeLabel: 'حجز متعدد الغرف',
        description: `حجز متعدد الغرف (${group.booking_type || 'عادي'}) — ${rooms.length} غرف (${roomNumbersStr})`,
        paymentMethod: '',
        debit: grandTotal,
        credit: 0,
        isCharge: true,
        isPayment: false,
        isRefund: false,
        sourceGroupId: group.id,
        sourceReservationId: null
      });
      emittedChargeSum = grandTotal;
    }

    const chargeDelta = roundMoney(grandTotal - emittedChargeSum);
    if (Math.abs(chargeDelta) > 0.005) {
      const adjDate = normalizeIsoDate(group.check_out_date) || todayStr;
      markIfInRange(adjDate);
      rawEntries.push({
        date: adjDate,
        sortOrder: 20,
        idKey: (group.id * 10000) + 500,
        ref: group.group_code,
        entryType: chargeDelta > 0 ? 'late_fee' : 'adjustment',
        entryTypeLabel: chargeDelta > 0 ? 'تعديل / تأخير' : 'تسوية / خصم',
        description: chargeDelta > 0
          ? `فروق تسوية / ليالٍ أو رسوم إضافية على المجموعة ${group.group_code}`
          : `تسوية / تخفيض إجمالي على المجموعة ${group.group_code}`,
        paymentMethod: '',
        debit: chargeDelta > 0 ? chargeDelta : 0,
        credit: chargeDelta < 0 ? Math.abs(chargeDelta) : 0,
        isCharge: true,
        isPayment: false,
        isRefund: false,
        sourceGroupId: group.id,
        sourceReservationId: null
      });
    }

    // 1b. Consolidated Master Payments & Refunds (ONE line per GREC-... receipt)
    for (const gp of (groupPayments || [])) {
      const amt = roundMoney(gp.amount || 0);
      if (Math.abs(amt) <= 0.005) continue;
      const pDate = normalizeIsoDate(gp.business_date) || normalizeIsoDate(gp.payment_date) || groupDefaultDate;
      const method = gp.payment_method || 'نقداً';
      markIfInRange(pDate);

      if (amt > 0) {
        const label = gp.payment_type === 'late_checkout_fee' ? 'سداد رسوم تأخير' : 'سند قبض موحد';
        rawEntries.push({
          date: pDate,
          sortOrder: 30,
          idKey: gp.id,
          ref: gp.master_receipt_number || `GP-${gp.id}`,
          entryType: 'payment',
          entryTypeLabel: label,
          description: gp.notes || `دفعة موحدة للمجموعة ${group.group_code} (${method})`,
          paymentMethod: method,
          debit: 0,
          credit: amt,
          isCharge: false,
          isPayment: true,
          isRefund: false,
          sourceGroupId: group.id,
          sourceReservationId: null
        });
      } else {
        rawEntries.push({
          date: pDate,
          sortOrder: 40,
          idKey: gp.id,
          ref: gp.master_receipt_number || `GP-${gp.id}`,
          entryType: 'refund',
          entryTypeLabel: 'استرداد فائض',
          description: gp.notes || `استرداد فائض — المجموعة ${group.group_code} (${method})`,
          paymentMethod: method,
          debit: Math.abs(amt),
          credit: 0,
          isCharge: false,
          isPayment: false,
          isRefund: true,
          sourceGroupId: group.id,
          sourceReservationId: null
        });
      }
    }

    // 1c. Direct Child-Room Payments not tied to a master group_payment (excluding internal rebalancing)
    for (const ip of (individualPayments || [])) {
      if (ip.payment_method === 'تسوية داخلية') continue;
      const amt = roundMoney(ip.amount || 0);
      if (Math.abs(amt) <= 0.005) continue;
      const pDate = normalizeIsoDate(ip.business_date) || normalizeIsoDate(ip.payment_date) || groupDefaultDate;
      const method = ip.payment_method || 'نقداً';
      markIfInRange(pDate);

      if (amt > 0) {
        const isDepApp = method === 'من التأمين' || ip.payment_type === 'deposit_applied';
        rawEntries.push({
          date: pDate,
          sortOrder: 31,
          idKey: ip.id,
          ref: ip.receipt_number || `#${ip.id}`,
          entryType: isDepApp ? 'deposit_applied' : 'payment',
          entryTypeLabel: isDepApp ? 'تطبيق تأمين' : 'سند قبض',
          description: ip.notes || `${isDepApp ? 'تطبيق تأمين' : 'دفعة مباشرة'} — غرفة ${ip.room_number} (${group.group_code})`,
          paymentMethod: method,
          debit: 0,
          credit: amt,
          isCharge: false,
          isPayment: true,
          isRefund: false,
          sourceGroupId: group.id,
          sourceReservationId: ip.reservation_id || null
        });
      } else {
        rawEntries.push({
          date: pDate,
          sortOrder: 41,
          idKey: ip.id,
          ref: ip.receipt_number || `#${ip.id}`,
          entryType: 'refund',
          entryTypeLabel: 'استرداد فائض',
          description: ip.notes || `استرداد مباشر — غرفة ${ip.room_number} (${group.group_code})`,
          paymentMethod: method,
          debit: Math.abs(amt),
          credit: 0,
          isCharge: false,
          isPayment: false,
          isRefund: true,
          sourceGroupId: group.id,
          sourceReservationId: ip.reservation_id || null
        });
      }
    }

    const bookingOverlaps = overlapsDateRange(group.check_in_date, group.check_out_date || group.check_in_date, range.startDate, range.endDate);
    if (bookingOverlaps || groupHasEntryInRange) {
      allBookings.push({
        id: group.id,
        ref: group.group_code,
        isMultiRoomGroup: true,
        bookingType: group.booking_type || 'عادي',
        roomsCount: rooms.length,
        activeRoomsCount: financials.activeRoomsCount || 0,
        roomNumbers: roomNumbersStr,
        checkInDate: group.check_in_date || '',
        checkOutDate: group.check_out_date || 'مفتوح',
        totalPrice: grandTotal,
        paidAmount: roundMoney(financials.totalPaid || 0),
        remainingBalance: roundMoney(financials.remainingBalance || 0),
        creditBalance: roundMoney(financials.creditBalance || 0),
        depositBalance: roundMoney(financials.totalDeposit || 0),
        status: group.status || 'مؤكد',
        paymentStatus: financials.paymentStatus || 'غير مدفوع',
        groupCode: group.group_code,
        sourceGroupId: group.id,
        sourceReservationId: null
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Individual Single-Room Reservations + Optional Hosted Occupant Stays
  // -------------------------------------------------------------------------
  const allResRows = queryAll(`
    SELECT r.id, r.group_id, r.status, r.check_in_date, r.check_out_date, r.created_business_date,
      rg.group_code, rg.primary_guest_id,
      COALESCE(pg.name, c.name) AS group_owner_name
    FROM reservations r
    LEFT JOIN reservation_groups rg ON rg.id = r.group_id
    LEFT JOIN guests pg ON pg.id = rg.primary_guest_id
    LEFT JOIN companies c ON COALESCE(r.company_id, rg.company_id) = c.id
    WHERE r.guest_id = ?
    ORDER BY r.check_in_date ASC, r.id ASC
  `, [gid]);

  let otherGroupStaysCount = 0;

  for (const row of allResRows) {
    const hasGroup = row.group_id !== null && row.group_id !== undefined;
    // Skip child rooms of groups already owned & consolidated in section 1 (ZERO double-counting!)
    if (hasGroup && ownedGroupIds.has(Number(row.group_id))) {
      continue;
    }

    const isOtherGroupStay = hasGroup;
    if (isOtherGroupStay) {
      otherGroupStaysCount += 1;
      if (!showOtherGroupStays) {
        continue;
      }
    }

    const resDetail = reservations.getReservationById(row.id);
    if (!resDetail) continue;

    const payments = queryAll(`
      SELECT p.id, p.receipt_number, p.amount, p.payment_method, p.payment_type,
        p.payment_date, p.business_date, p.notes
      FROM payments p
      WHERE p.reservation_id = ?
        AND p.payment_method != 'تسوية داخلية'
      ORDER BY COALESCE(p.business_date, substr(p.payment_date, 1, 10)) ASC, p.id ASC
    `, [row.id]);

    const netPaid = roundMoney(payments.reduce((sum, p) => sum + Number(p.amount || 0), 0));
    const isCancelled = resDetail.status === 'ملغي';

    if (isCancelled) {
      cancelledCount += 1;
      if (!includeCancelled && Math.abs(netPaid) <= 0.005) {
        continue;
      }
    }

    const depBal = roundMoney(Math.max(0, resDetail.deposit_ledger_balance || 0));
    heldDepositBalance = roundMoney(heldDepositBalance + depBal);

    const effectiveTotal = isCancelled
      ? 0
      : roundMoney(
        resDetail.status === 'مؤكد' && resDetail.running_total !== undefined && resDetail.running_total !== null
          ? resDetail.running_total
          : (resDetail.total_price || 0)
      );

    const resDefaultDate = normalizeIsoDate(resDetail.check_in_date)
      || normalizeIsoDate(resDetail.created_business_date)
      || todayStr;

    let resHasEntryInRange = false;
    const markIfInRange = (isoDate) => {
      const d = normalizeIsoDate(isoDate);
      if (!range.startDate && !range.endDate) {
        resHasEntryInRange = true;
        return;
      }
      if (!d) return;
      if (range.startDate && d < range.startDate) return;
      if (range.endDate && d > range.endDate) return;
      resHasEntryInRange = true;
    };

    const hostTag = isOtherGroupStay && (row.group_owner_name || row.group_code)
      ? ` [ضمن مجموعة: ${row.group_owner_name || row.group_code}]`
      : '';

    // 2a. Charges (Debits)
    if (!isCancelled) {
      const lateFee = Math.max(0, roundMoney(resDetail.late_checkout_fee || 0));
      const stayCharge = roundMoney(effectiveTotal - lateFee);
      let emittedSum = 0;

      if (resDetail.booking_type === 'حجز شهري') {
        const periods = queryAll(
          'SELECT period_index, period_kind, period_start_date, period_end_date, net_amount FROM monthly_stay_periods WHERE reservation_id = ? ORDER BY period_index ASC, id ASC',
          [row.id]
        );
        if (periods.length > 0) {
          for (const prd of periods) {
            const pNet = roundMoney(prd.net_amount || 0);
            if (Math.abs(pNet) <= 0.005 && periods.length > 1) continue;
            const pDate = normalizeIsoDate(prd.period_start_date) || resDefaultDate;
            const isExt = prd.period_index > 1 || prd.period_kind === 'partial_nights';
            const prdLabel = prd.period_kind === 'partial_nights'
              ? 'ليالٍ إضافية'
              : `الشهر ${prd.period_index}`;
            markIfInRange(pDate);
            rawEntries.push({
              date: pDate,
              sortOrder: isExt ? 15 : 10,
              idKey: (row.id * 1000) + (prd.period_index || 1),
              ref: `#${row.id}`,
              entryType: isExt ? 'extension' : 'booking',
              entryTypeLabel: isExt ? 'تمديد' : 'حجز',
              description: `حجز شهري — غرفة ${resDetail.room_number} — ${prdLabel} (${prd.period_start_date} ← ${prd.period_end_date})${hostTag}`,
              paymentMethod: '',
              debit: pNet >= 0 ? pNet : 0,
              credit: pNet < 0 ? Math.abs(pNet) : 0,
              isCharge: true,
              isPayment: false,
              isRefund: false,
              sourceGroupId: row.group_id || null,
              sourceReservationId: row.id
            });
            emittedSum = roundMoney(emittedSum + pNet);
          }
        }
      }

      if (emittedSum === 0 && (stayCharge > 0 || (effectiveTotal === 0 && lateFee === 0))) {
        const periodTxt = resDetail.check_out_date && resDetail.check_out_date !== 'مفتوح'
          ? ` (${resDetail.check_in_date} ← ${resDetail.check_out_date})`
          : ` (من ${resDetail.check_in_date})`;
        markIfInRange(resDefaultDate);
        rawEntries.push({
          date: resDefaultDate,
          sortOrder: 10,
          idKey: row.id * 1000,
          ref: `#${row.id}`,
          entryType: 'booking',
          entryTypeLabel: 'حجز',
          description: `حجز ${resDetail.booking_type || 'عادي'} — غرفة ${resDetail.room_number} (${resDetail.room_type || ''})${periodTxt}${hostTag}`,
          paymentMethod: '',
          debit: stayCharge >= 0 ? stayCharge : 0,
          credit: stayCharge < 0 ? Math.abs(stayCharge) : 0,
          isCharge: true,
          isPayment: false,
          isRefund: false,
          sourceGroupId: row.group_id || null,
          sourceReservationId: row.id
        });
        emittedSum = stayCharge;
      }

      const stayDelta = roundMoney(stayCharge - emittedSum);
      if (Math.abs(stayDelta) > 0.005) {
        const adjDate = normalizeIsoDate(resDetail.check_out_date) || todayStr;
        markIfInRange(adjDate);
        rawEntries.push({
          date: adjDate,
          sortOrder: 18,
          idKey: (row.id * 1000) + 400,
          ref: `#${row.id}`,
          entryType: stayDelta > 0 ? 'extension' : 'adjustment',
          entryTypeLabel: stayDelta > 0 ? 'أيام إضافية' : 'تسوية',
          description: stayDelta > 0
            ? `استحقاق أيام إضافية / تأخير — غرفة ${resDetail.room_number} (حجز #${row.id})${hostTag}`
            : `تسوية على الحجز #${row.id} — غرفة ${resDetail.room_number}${hostTag}`,
          paymentMethod: '',
          debit: stayDelta > 0 ? stayDelta : 0,
          credit: stayDelta < 0 ? Math.abs(stayDelta) : 0,
          isCharge: true,
          isPayment: false,
          isRefund: false,
          sourceGroupId: row.group_id || null,
          sourceReservationId: row.id
        });
      }

      if (lateFee > 0.005) {
        const feeDate = normalizeIsoDate(resDetail.check_out_date) || todayStr;
        markIfInRange(feeDate);
        rawEntries.push({
          date: feeDate,
          sortOrder: 20,
          idKey: (row.id * 1000) + 500,
          ref: `#${row.id}`,
          entryType: 'late_fee',
          entryTypeLabel: 'رسوم تأخير',
          description: `رسوم مغادرة متأخرة — غرفة ${resDetail.room_number} (حجز #${row.id})${hostTag}`,
          paymentMethod: '',
          debit: lateFee,
          credit: 0,
          isCharge: true,
          isPayment: false,
          isRefund: false,
          sourceGroupId: row.group_id || null,
          sourceReservationId: row.id
        });
      }
    }

    // 2b. Payments & Refunds
    for (const p of payments) {
      const amt = roundMoney(p.amount || 0);
      if (Math.abs(amt) <= 0.005) continue;
      const pDate = normalizeIsoDate(p.business_date) || normalizeIsoDate(p.payment_date) || resDefaultDate;
      const method = p.payment_method || 'نقداً';
      markIfInRange(pDate);

      if (amt > 0) {
        const isDepApp = method === 'من التأمين' || p.payment_type === 'deposit_applied';
        const label = isDepApp
          ? 'تطبيق تأمين'
          : (p.payment_type === 'late_checkout_fee' ? 'سداد رسوم تأخير' : 'سند قبض');
        rawEntries.push({
          date: pDate,
          sortOrder: 30,
          idKey: p.id,
          ref: p.receipt_number || `#${p.id}`,
          entryType: isDepApp ? 'deposit_applied' : 'payment',
          entryTypeLabel: label,
          description: p.notes || `${label} — غرفة ${resDetail.room_number} (حجز #${row.id})${hostTag}`,
          paymentMethod: method,
          debit: 0,
          credit: amt,
          isCharge: false,
          isPayment: true,
          isRefund: false,
          sourceGroupId: row.group_id || null,
          sourceReservationId: row.id
        });
      } else {
        rawEntries.push({
          date: pDate,
          sortOrder: 40,
          idKey: p.id,
          ref: p.receipt_number || `#${p.id}`,
          entryType: 'refund',
          entryTypeLabel: 'استرداد فائض',
          description: p.notes || `استرداد فائض — غرفة ${resDetail.room_number} (حجز #${row.id})${hostTag}`,
          paymentMethod: method,
          debit: Math.abs(amt),
          credit: 0,
          isCharge: false,
          isPayment: false,
          isRefund: true,
          sourceGroupId: row.group_id || null,
          sourceReservationId: row.id
        });
      }
    }

    const rawRem = roundMoney(effectiveTotal - netPaid);
    const remainingBalance = Math.max(0, rawRem);
    const creditBalance = rawRem < -0.005 ? roundMoney(Math.abs(rawRem)) : 0;

    let paymentStatus = resDetail.payment_status || 'غير مدفوع';
    if (isCancelled) {
      paymentStatus = 'ملغي';
    } else if (creditBalance > 0) {
      paymentStatus = 'رصيد دائن';
    } else if (remainingBalance <= 0.005 && (effectiveTotal > 0 || netPaid > 0 || resDetail.status === 'مكتمل')) {
      paymentStatus = 'مدفوع بالكامل';
    } else if (netPaid > 0.005) {
      paymentStatus = 'مدفوع جزئياً';
    }

    const bookingOverlaps = overlapsDateRange(resDetail.check_in_date, resDetail.check_out_date || resDetail.check_in_date, range.startDate, range.endDate);
    if (bookingOverlaps || resHasEntryInRange) {
      allBookings.push({
        id: row.id,
        ref: `#${row.id}`,
        isMultiRoomGroup: false,
        bookingType: resDetail.booking_type || 'عادي',
        roomsCount: 1,
        roomNumbers: String(resDetail.room_number || '-'),
        roomType: resDetail.room_type || '',
        checkInDate: resDetail.check_in_date || '',
        checkOutDate: resDetail.check_out_date || 'مفتوح',
        totalPrice: effectiveTotal,
        paidAmount: netPaid,
        remainingBalance,
        creditBalance,
        depositBalance: depBal,
        status: resDetail.status || 'مؤكد',
        paymentStatus,
        isOtherGroupStay,
        groupOwnerName: row.group_owner_name || null,
        groupCode: row.group_code || null,
        sourceGroupId: row.group_id || null,
        sourceReservationId: row.id
      });
    }
  }

  allBookings.sort((a, b) => {
    const da = String(a.checkInDate || '');
    const db = String(b.checkInDate || '');
    if (da !== db) return da.localeCompare(db);
    return (a.id || 0) - (b.id || 0);
  });

  const ledger = buildStatementLedger({
    rawEntries,
    startDate: range.startDate,
    endDate: range.endDate
  });

  const totalRoomsInPeriod = allBookings.reduce((sum, b) => sum + Number(b.roomsCount || 1), 0);

  return {
    statementType: 'guest',
    generatedAt: new Date().toISOString(),
    businessDate: todayStr,
    entity: {
      id: guest.id,
      name: guest.name || '',
      phone: guest.phone || '',
      idNumber: guest.id_number || '',
      nationality: guest.nationality || 'سعودي',
      isBanned: Number(guest.is_banned) === 1
    },
    period: {
      startDate: range.startDate,
      endDate: range.endDate,
      isAllTime: !range.startDate && !range.endDate,
      effectiveFrom: range.startDate || ledger.allTimeRange.firstDate || todayStr,
      effectiveTo: range.endDate || ledger.allTimeRange.lastDate || todayStr
    },
    allTimeRange: ledger.allTimeRange,
    filters: {
      includeCancelled: Boolean(includeCancelled),
      includeOtherGroupStays: showOtherGroupStays
    },
    meta: {
      cancelledCount,
      otherGroupStaysCount,
      ownedGroupsCount: ownedGroupRows.length
    },
    summary: {
      openingBalance: ledger.openingBalance,
      periodCharges: ledger.periodCharges,
      periodPayments: ledger.periodPayments,
      periodRefunds: ledger.periodRefunds,
      netPaidInPeriod: ledger.netPaidInPeriod,
      periodDebits: ledger.periodDebits,
      periodCredits: ledger.periodCredits,
      closingBalance: ledger.closingBalance,
      heldDepositBalance,
      bookingsCount: allBookings.length,
      roomsCount: totalRoomsInPeriod,
      paymentsCount: ledger.paymentsCount,
      refundsCount: ledger.refundsCount
    },
    bookingsSummary: allBookings,
    ledgerEntries: ledger.ledgerEntries
  };
}

module.exports = {
  getGuestAccountStatement
};
