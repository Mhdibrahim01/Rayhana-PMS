/**
 * نظام ريحانة للوحدات السكنية (Rayhana Suites ERP)
 * Universal Multi-Room Group Reservations UI (dashboard-groups.js)
 *
 * Powers multi-room bookings (Master Folio) for ANY customer/guest:
 * individuals, families, groups, or organizations registered in the Guests Directory.
 */

(function (App) {
  'use strict';

  const State = {
    currentGroupDetail: null,
    currentInvoiceData: null,
    invoiceCycleIndex: -1,
    invoiceHeaderProfile: 'daily', // 'daily' (no seal) | 'monthly' (with seal)
    invoicePolicies: [],
    bookingRoomsMap: new Map(), // roomId -> { room, customRate, guestName, guestIdNumber, guestNationality }
    selectedPrimaryGuest: null, // matched guest record from searchGuest / directory
    lastAutoFilledGuestId: null,
    isProgrammaticGuestFill: false,
    guestSearchTimer: null,
    guestSearchReqId: 0,
    guestAutofillTimer: null,
    guestAutofillReqId: 0,
    modalsMounted: false
  };

  function esc(val) {
    if (App?.Helpers?.escapeHtml) return App.Helpers.escapeHtml(val);
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, type = 'info') {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type);
    } else if (App?.Helpers?.showToast) {
      App.Helpers.showToast(msg, type);
    }
  }

  const grpRoundMoney = (v) => (App?.Helpers?.roundMoney
    ? App.Helpers.roundMoney(v)
    : Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100);

  const GROUP_NATIONALITIES = [
    'سعودي', 'إماراتي', 'كويتي', 'بحريني', 'عماني', 'قطري',
    'مصري', 'يمني', 'سوداني', 'سوري', 'أردني', 'لبناني',
    'فلسطيني', 'عراقي', 'مغربي', 'جزائري', 'تونسي',
    'هندي', 'باكستاني', 'بنجلاديشي', 'فلبيني', 'إندونيسي',
    'تركي', 'بريطاني', 'أمريكي', 'كندي', 'أخرى'
  ];

  function buildNationalityOptionsHtml(selectedVal = 'سعودي') {
    const clean = String(selectedVal || 'سعودي').trim() || 'سعودي';
    const hasExact = GROUP_NATIONALITIES.includes(clean);
    const options = GROUP_NATIONALITIES.map((nat) =>
      `<option value="${esc(nat)}" ${nat === clean ? 'selected' : ''}>${esc(nat === 'أخرى' ? 'أخرى...' : nat)}</option>`
    );
    if (!hasExact) {
      options.unshift(`<option value="${esc(clean)}" selected>${esc(clean)}</option>`);
    }
    return options.join('');
  }

  function getDefaultGroupNationality() {
    const sel = document.getElementById('grp-bk-guest-nationality')?.value || 'سعودي';
    if (sel === 'أخرى') {
      return document.getElementById('grp-bk-guest-nationality-custom')?.value.trim() || 'أخرى';
    }
    return sel;
  }

  function fmtMoney(v) {
    return new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(v) || 0);
  }

  function getBizToday() {
    if (App?.State?.businessDate) return App.State.businessDate;
    if (App?.Helpers?.getLocalDateString) return App.Helpers.getLocalDateString();
    return new Date().toISOString().slice(0, 10);
  }

  function addDaysIso(isoDate, days) {
    const parts = String(isoDate || getBizToday()).slice(0, 10).split('-').map(Number);
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  }

  function diffNights(startIso, endIso) {
    if (!startIso || !endIso) return 1;
    const d1 = Date.parse(`${String(startIso).slice(0, 10)}T00:00:00Z`);
    const d2 = Date.parse(`${String(endIso).slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(d1) || !Number.isFinite(d2) || d2 <= d1) return 1;
    return Math.max(1, Math.round((d2 - d1) / 86400000));
  }

  function refreshAllRelatedViews() {
    if (App?.Helpers?.loadReservationsData) App.Helpers.loadReservationsData();
    if (App?.Helpers?.loadRoomsData) App.Helpers.loadRoomsData();
    if (App?.Helpers?.loadGuestsData) App.Helpers.loadGuestsData();
    if (App?.Helpers?.loadOverviewData) App.Helpers.loadOverviewData();
  }

  function statusBadgeHtml(status) {
    if (App?.Helpers?.getReservationStatusBadge) return App.Helpers.getReservationStatusBadge(status);
    return `<span class="badge">${esc(status)}</span>`;
  }

  function paymentBadgeHtml(status) {
    if (App?.Helpers?.getPaymentStatusBadge) return App.Helpers.getPaymentStatusBadge(status);
    return `<span class="badge">${esc(status)}</span>`;
  }

  // =========================================================================
  // 1. MOUNT MODALS ONCE (Event-Delegated, Zero Inline Handlers)
  // =========================================================================
  function ensureModalsMounted() {
    if (State.modalsMounted) return;
    State.modalsMounted = true;

    const host = document.createElement('div');
    host.id = 'group-modals-host';
    host.innerHTML = `
      <!-- A. Create Universal Multi-Room Booking Modal -->
      <div id="corp-booking-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 1020px;">
          <div class="corp-modal-header">
            <div>
              <h3 style="margin:0; font-size:1.1rem; font-weight:800; color:#0f172a;">🛏️ إنشاء حجز متعدد الغرف (فاتورة موحدة)</h3>
              <p style="margin:2px 0 0; font-size:0.78rem; color:#64748b;">احجز عدة غرف لأي عميل (فرد، عائلة، أو مجموعة) بدفعة موحدة وفاتورة مجمعة واحدة.</p>
            </div>
            <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-booking-modal">✕</button>
          </div>
          <form id="corp-booking-form">
            <div class="corp-modal-body" style="display:flex; flex-direction:column; gap:16px;">
              <!-- Step 1: Primary Customer / Guest Details + Quick Search -->
              <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px;">
                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
                  <strong style="font-size:0.88rem; color:#0f172a;">بيانات العميل / صاحب الحجز</strong>
                  <div class="grp-guest-search-wrap" style="width:310px; max-width:100%;">
                    <input id="grp-bk-guest-search" type="search" class="corp-inline-input" placeholder="🔍 بحث سريع في النزلاء بالاسم أو الجوال أو الهوية..." autocomplete="off">
                    <div id="grp-bk-guest-suggestions" class="grp-guest-suggestions"></div>
                  </div>
                </div>

                <div id="grp-bk-ban-banner" style="display:none; margin-bottom:10px; padding:9px 12px; border-radius:8px; background:#fef2f2; border:1px solid #fca5a5; color:#991b1b; font-size:0.82rem; font-weight:700;">
                  <div id="grp-bk-ban-text"></div>
                  <label id="grp-bk-ban-override-wrap" style="display:none; align-items:center; gap:6px; margin-top:6px; cursor:pointer; color:#7f1d1d;">
                    <input type="checkbox" id="grp-bk-ban-override">
                    <span>تجاوز الحظر بمسؤولية المدير (Admin Override)</span>
                  </label>
                </div>

                <div class="corp-form-grid">
                  <div class="corp-field">
                    <label for="grp-bk-guest-name">اسم العميل / صاحب الحجز *</label>
                    <input id="grp-bk-guest-name" type="text" required placeholder="الاسم الكامل للعميل أو الجهة">
                  </div>
                  <div class="corp-field">
                    <label for="grp-bk-guest-phone">رقم الجوال</label>
                    <input id="grp-bk-guest-phone" type="text" dir="ltr" placeholder="05xxxxxxxx">
                  </div>
                  <div class="corp-field">
                    <label for="grp-bk-guest-id">رقم الهوية / الإقامة / الجواز</label>
                    <input id="grp-bk-guest-id" type="text" dir="ltr" placeholder="10 أرقام أو جواز">
                  </div>
                  <div class="corp-field">
                    <label for="grp-bk-guest-nationality">الجنسية</label>
                    <select id="grp-bk-guest-nationality">
                      ${buildNationalityOptionsHtml('سعودي')}
                    </select>
                    <input id="grp-bk-guest-nationality-custom" type="text" placeholder="اكتب اسم الجنسية..." style="display:none; margin-top:4px;">
                  </div>
                </div>

                <div style="margin-top:8px; font-size:0.75rem; color:#475569; display:flex; align-items:center; gap:6px;">
                  <span>⚡ إدخال رقم الجوال أو رقم الهوية / الجواز يسترجع بيانات العميل المسجل تلقائياً</span>
                </div>

                <div style="margin-top:10px; padding-top:8px; border-top:1px dashed #cbd5e1; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;">
                  <label style="display:inline-flex; align-items:center; gap:6px; font-size:0.82rem; font-weight:700; color:#1e3a8a; cursor:pointer;">
                    <input type="checkbox" id="corp-bk-per-room-guests">
                    <span>إدخال اسم وهوية وجنسية نزيل مختلف لكل غرفة (اختياري)</span>
                  </label>
                  <span id="grp-bk-linked-badge" style="display:none; font-size:0.76rem; font-weight:700; color:#047857; background:#ecfdf5; border:1px solid #a7f3d0; border-radius:999px; padding:2px 9px;"></span>
                </div>
              </div>

              <!-- Step 2: Stay Type & Dates -->
              <div class="corp-form-grid">
                <div class="corp-field">
                  <label for="corp-bk-type">نوع الحجز *</label>
                  <select id="corp-bk-type">
                    <option value="عادي">يومي (عادي)</option>
                    <option value="حجز شهري">شهري</option>
                    <option value="استخدام يومي">استخدام يومي</option>
                    <option value="عقد مفتوح">عقد مفتوح</option>
                  </select>
                </div>
                <div class="corp-field">
                  <label for="corp-bk-checkin">تاريخ الوصول *</label>
                  <input id="corp-bk-checkin" type="date" required>
                </div>
                <div class="corp-field" id="corp-bk-checkout-wrap">
                  <label for="corp-bk-checkout">تاريخ المغادرة *</label>
                  <input id="corp-bk-checkout" type="date">
                </div>
                <div class="corp-field" id="corp-bk-months-wrap" style="display:none;">
                  <label for="corp-bk-months">عدد الأشهر</label>
                  <input id="corp-bk-months" type="number" min="1" max="12" value="1">
                </div>
              </div>

              <!-- Step 3: Multi-Room Picker -->
              <div>
                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
                  <strong style="font-size:0.9rem; color:#0f172a;">
                    اختيار الغرف (<span id="corp-bk-selected-count" style="color:#1d4ed8;">0</span> غرف مختارة)
                  </strong>
                  <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                    <label style="display:inline-flex; align-items:center; gap:5px; font-size:0.8rem; font-weight:700; color:#1e3a8a; cursor:pointer;">
                      <input type="checkbox" id="corp-bk-available-only" checked>
                      <span>إظهار الغرف المتاحة فقط</span>
                    </label>
                    <input id="corp-bk-room-search" type="search" placeholder="بحث برقم الغرفة أو النوع..." style="padding:6px 10px; border:1px solid #cbd5e1; border-radius:8px; font-size:0.82rem; width:220px;">
                  </div>
                </div>
                <div id="corp-bk-room-picker" class="corp-room-picker-grid"></div>
              </div>

              <!-- Selected Rooms Pricing & Occupants Table -->
              <div id="corp-bk-selected-wrap" class="corp-selected-rooms-wrap" style="display:none;">
                <table class="corp-selected-rooms-table">
                  <thead>
                    <tr>
                      <th style="min-width:84px;">الغرفة</th>
                      <th style="min-width:130px;">النوع</th>
                      <th style="min-width:105px; width:115px;">السعر (ر.س)</th>
                      <th class="corp-per-room-col" style="display:none; min-width:155px;">اسم المقيم</th>
                      <th class="corp-per-room-col" style="display:none; min-width:130px;">الهوية / الجواز</th>
                      <th class="corp-per-room-col" style="display:none; min-width:125px;">الجنسية</th>
                      <th style="min-width:100px; white-space:nowrap;">الإجمالي</th>
                      <th style="width:52px; text-align:center;">إزالة</th>
                    </tr>
                  </thead>
                  <tbody id="corp-bk-selected-tbody"></tbody>
                </table>
              </div>

              <!-- Step 4: Consolidated Financials -->
              <div class="corp-form-grid">
                <div class="corp-field">
                  <label for="corp-bk-discount">خصم المجموعة (ر.س)</label>
                  <input id="corp-bk-discount" type="number" min="0" step="0.01" value="0">
                </div>
                <div class="corp-field">
                  <label for="corp-bk-discount-reason">سبب الخصم</label>
                  <input id="corp-bk-discount-reason" type="text" placeholder="مطلوب عند إدخال خصم">
                </div>
                <div class="corp-field">
                  <label for="corp-bk-paid">الدفعة المقدمة للمجموعة (ر.س)</label>
                  <input id="corp-bk-paid" type="number" min="0" step="0.01" value="0">
                </div>
                <div class="corp-field">
                  <label for="corp-bk-deposit">تأمين موحد للمجموعة (ر.س)</label>
                  <input id="corp-bk-deposit" type="number" min="0" step="0.01" value="0">
                </div>
                <div class="corp-field">
                  <label for="corp-bk-paymethod">وسيلة الدفع</label>
                  <select id="corp-bk-paymethod">
                    <option value="نقداً">نقداً</option>
                    <option value="بطاقة / مدى">بطاقة / مدى</option>
                    <option value="تحويل بنكي">تحويل بنكي</option>
                  </select>
                </div>
                <div class="corp-field">
                  <label for="corp-bk-notes">ملاحظات الحجز</label>
                  <input id="corp-bk-notes" type="text" placeholder="ملاحظات إضافية (اختياري)...">
                </div>
              </div>

              <!-- Live Totals Banner -->
              <div class="corp-summary-box">
                <div class="corp-summary-metric"><span>عدد الغرف</span><strong id="corp-sum-rooms">0</strong></div>
                <div class="corp-summary-metric"><span>الإجمالي قبل الخصم</span><strong id="corp-sum-gross">0.00 ر.س</strong></div>
                <div class="corp-summary-metric"><span>الخصم</span><strong id="corp-sum-discount" style="color:#b45309;">0.00 ر.س</strong></div>
                <div class="corp-summary-metric"><span>صافي الفاتورة الموحدة</span><strong id="corp-sum-net" style="color:#1e3a8a;">0.00 ر.س</strong></div>
                <div class="corp-summary-metric"><span>المتبقي للسداد</span><strong id="corp-sum-rem" style="color:#dc2626;">0.00 ر.س</strong></div>
              </div>
            </div>
            <div class="corp-modal-footer">
              <button type="button" class="btn btn-secondary" data-corp-close="corp-booking-modal">إلغاء</button>
              <button type="submit" id="corp-booking-submit-btn" class="btn btn-primary">تأكيد الحجز وإصدار الفاتورة الموحدة</button>
            </div>
          </form>
        </div>
      </div>

      <!-- B. Group Folio Management Modal -->
      <div id="corp-folio-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 980px;">
          <div class="corp-modal-header">
            <div>
              <h3 id="corp-folio-title" style="margin:0; font-size:1.1rem; font-weight:800; color:#0f172a;">ملف الحجز متعدد الغرف</h3>
              <p id="corp-folio-subtitle" style="margin:2px 0 0; font-size:0.8rem; color:#64748b;"></p>
            </div>
            <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-folio-modal">✕</button>
          </div>
          <div id="corp-folio-body" class="corp-modal-body"></div>
          <div id="corp-folio-footer" class="corp-modal-footer"></div>
        </div>
      </div>

      <!-- C. Group Payment Modal -->
      <div id="corp-payment-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 500px;">
          <div class="corp-modal-header">
            <h3 style="margin:0; font-size:1.05rem; font-weight:800; color:#0f172a;">💳 تسجيل دفعة موحدة للمجموعة</h3>
            <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-payment-modal">✕</button>
          </div>
          <form id="corp-payment-form">
            <div class="corp-modal-body" style="display:flex; flex-direction:column; gap:12px;">
              <div id="corp-pay-info" style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; font-size:0.86rem;"></div>
              <div class="corp-field">
                <label for="corp-pay-amount">مبلغ الدفعة (ر.س) *</label>
                <input id="corp-pay-amount" type="number" min="0.01" step="0.01" required>
              </div>
              <div class="corp-field">
                <label for="corp-pay-method">وسيلة الدفع *</label>
                <select id="corp-pay-method">
                  <option value="نقداً">نقداً</option>
                  <option value="بطاقة / مدى">بطاقة / مدى</option>
                  <option value="تحويل بنكي">تحويل بنكي</option>
                </select>
              </div>
              <div class="corp-field">
                <label for="corp-pay-notes">ملاحظات / رقم الحوالة</label>
                <input id="corp-pay-notes" type="text" placeholder="رقم الحوالة البنكية أو ملاحظة السند...">
              </div>
            </div>
            <div class="corp-modal-footer">
              <button type="button" class="btn btn-secondary" data-corp-close="corp-payment-modal">إلغاء</button>
              <button type="submit" class="btn btn-primary">تأكيد وتسجيل السند الموحد</button>
            </div>
          </form>
        </div>
      </div>

      <!-- D. Group Checkout Modal (3-Mode Flexible Settlement) -->
      <div id="corp-checkout-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 650px;">
          <div class="corp-modal-header">
            <h3 style="margin:0; font-size:1.05rem; font-weight:800; color:#0f172a;">🚪 تسوية ومغادرة الحجز متعدد الغرف</h3>
            <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-checkout-modal">✕</button>
          </div>
          <form id="corp-checkout-form">
            <div class="corp-modal-body" style="display:flex; flex-direction:column; gap:12px;">
              <div id="corp-co-summary" style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; font-size:0.86rem;"></div>

              <!-- 3-Mode Settlement Selector -->
              <div id="corp-co-settlement-wrap" style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:10px; padding:11px 12px;">
                <div style="font-size:0.84rem; font-weight:800; color:#1e293b; margin-bottom:8px;">طريقة احتساب فاتورة المغادرة والتسوية</div>
                <div style="display:flex; flex-direction:column; gap:7px;">
                  <label id="corp-co-mode-opt-contract" style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px; background:#fff; cursor:pointer; font-size:0.83rem;">
                    <span style="display:flex; align-items:center; gap:8px;">
                      <input type="radio" name="corp-co-mode" value="contract" checked>
                      <span><strong>قيمة العقد بالكامل</strong> <small style="color:#64748b;">(احتساب كامل الفترة المتعاقد عليها)</small></span>
                    </span>
                    <strong id="corp-co-mode-amt-contract" dir="ltr" style="color:#1e293b;">0 ر.س</strong>
                  </label>
                  <label id="corp-co-mode-opt-actual" style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px; background:#fff; cursor:pointer; font-size:0.83rem;">
                    <span style="display:flex; align-items:center; gap:8px;">
                      <input type="radio" name="corp-co-mode" value="actual">
                      <span><strong>المدة الفعلية المستهلكة</strong> <small id="corp-co-mode-actual-desc" style="color:#64748b;">(أشهر مكتملة + أيام متبقية بسعر اليوم بحد أقصى شهر)</small></span>
                    </span>
                    <strong id="corp-co-mode-amt-actual" dir="ltr" style="color:#047857;">0 ر.س</strong>
                  </label>
                  <label id="corp-co-mode-opt-custom" style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px; background:#fff; cursor:pointer; font-size:0.83rem;">
                    <span style="display:flex; align-items:center; gap:8px;">
                      <input type="radio" name="corp-co-mode" value="custom">
                      <span><strong>مبلغ تسوية مخصص متفق عليه</strong> <small style="color:#4338ca;">(للمدير فقط — تحديد السعر النهائي بحرية)</small></span>
                    </span>
                    <span style="font-size:0.75rem; font-weight:700; color:#4338ca; background:#eef2ff; padding:2px 8px; border-radius:6px;">Admin</span>
                  </label>
                </div>
                <div id="corp-co-nonadmin-note" style="display:none; margin-top:7px; font-size:0.76rem; color:#64748b; background:#f1f5f9; padding:6px 9px; border-radius:6px;">
                  ملاحظة: خيارات التسوية الاستثنائية والمبلغ المخصص والخصم الإضافي متاحة لصلاحية المدير (Admin) فقط.
                </div>
                <div id="corp-co-custom-wrap" style="display:none; margin-top:10px; padding-top:10px; border-top:1px dashed #cbd5e1;">
                  <div class="corp-form-grid">
                    <div class="corp-field">
                      <label for="corp-co-custom-total">المبلغ النهائي المتفق عليه للمجموعة (ر.س) *</label>
                      <input id="corp-co-custom-total" type="number" min="0" step="0.01" placeholder="أدخل المبلغ النهائي">
                    </div>
                    <div class="corp-field">
                      <label for="corp-co-custom-reason">سبب التسوية المخصصة *</label>
                      <input id="corp-co-custom-reason" type="text" placeholder="مثال: اتفاق مغادرة مبكرة مع العميل">
                    </div>
                  </div>
                </div>
                <div class="corp-field" id="corp-co-policy-reason-wrap" style="display:none; margin-top:10px; padding-top:10px; border-top:1px dashed #cbd5e1;">
                  <label for="corp-co-policy-reason">سبب الاستثناء الإداري (احتساب المدة الفعلية للعقد الشهري) *</label>
                  <input id="corp-co-policy-reason" type="text" placeholder="مثال: موافقة الإدارة على إنهاء العقد مبكراً">
                </div>
              </div>

              <div class="corp-form-grid">
                <div class="corp-field">
                  <label for="corp-co-latefee">رسوم مغادرة متأخرة (ر.س)</label>
                  <input id="corp-co-latefee" type="number" min="0" step="0.01" value="0">
                </div>
                <div class="corp-field corp-co-admin-discount-field">
                  <label for="corp-co-discount">خصم إضافي عند المغادرة (ر.س - للمدير)</label>
                  <input id="corp-co-discount" type="number" min="0" step="0.01" value="0">
                </div>
                <div class="corp-field corp-co-admin-discount-field" style="grid-column:1 / -1;">
                  <label for="corp-co-discount-reason">سبب الخصم الإضافي</label>
                  <input id="corp-co-discount-reason" type="text" placeholder="مطلوب عند إضافة خصم">
                </div>
                <div class="corp-field">
                  <label for="corp-co-deposit-action">تصرف التأمين الموحد</label>
                  <select id="corp-co-deposit-action">
                    <option value="refund">استرداد التأمين للعميل</option>
                    <option value="apply">تطبيق التأمين لسداد المتبقي</option>
                    <option value="retain">مصادرة التأمين</option>
                  </select>
                </div>
                <div class="corp-field">
                  <label for="corp-co-paymethod">وسيلة السداد / الاسترداد</label>
                  <select id="corp-co-paymethod">
                    <option value="نقداً">نقداً</option>
                    <option value="بطاقة / مدى">بطاقة / مدى</option>
                    <option value="تحويل بنكي">تحويل بنكي</option>
                  </select>
                </div>
                <div class="corp-field" id="corp-co-paidnow-wrap">
                  <label for="corp-co-paidnow">المبلغ المدفوع الآن (ر.س)</label>
                  <input id="corp-co-paidnow" type="number" min="0" step="0.01" value="0">
                </div>
              </div>
              <label id="corp-co-deferred-wrap" style="display:flex; align-items:center; gap:8px; padding:10px; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; font-size:0.83rem; font-weight:700; color:#92400e; cursor:pointer;">
                <input type="checkbox" id="corp-co-deferred">
                <span>السماح بالمغادرة بالآجل (تبقى الذمة المالية مفتوحة على حساب العميل للسداد لاحقاً)</span>
              </label>
            </div>
            <div class="corp-modal-footer">
              <button type="button" class="btn btn-secondary" data-corp-close="corp-checkout-modal">إلغاء</button>
              <button type="submit" class="btn btn-primary">تأكيد مغادرة جميع الغرف النشطة</button>
            </div>
          </form>
        </div>
      </div>

      <!-- E. Group Extend Modal (with Live Preview) -->
      <div id="corp-extend-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 540px;">
          <div class="corp-modal-header">
            <h3 style="margin:0; font-size:1.05rem; font-weight:800; color:#0f172a;">📅 تمديد إقامة الحجز متعدد الغرف</h3>
            <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-extend-modal">✕</button>
          </div>
          <form id="corp-extend-form">
            <div class="corp-modal-body" style="display:flex; flex-direction:column; gap:12px;">
              <div id="corp-ext-info" style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; font-size:0.86rem;"></div>
              <div class="corp-field" id="corp-ext-mode-wrap" style="display:none;">
                <label for="corp-ext-mode">طريقة التمديد للحجز الشهري</label>
                <select id="corp-ext-mode">
                  <option value="months">تمديد شهري (بعدد الأشهر — سند مستقل للشهر الجديد)</option>
                  <option value="date">تمديد بتاريخ محدد (ليالٍ إضافية)</option>
                </select>
              </div>
              <div class="corp-field" id="corp-ext-months-wrap" style="display:none;">
                <label for="corp-ext-months">عدد الأشهر الإضافية *</label>
                <input id="corp-ext-months" type="number" min="1" max="12" value="1">
              </div>
              <div class="corp-field" id="corp-ext-date-wrap">
                <label for="corp-ext-newdate">تاريخ المغادرة الجديد *</label>
                <input id="corp-ext-newdate" type="date">
              </div>
              <div id="corp-ext-preview" style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:10px; padding:10px 12px; font-size:0.84rem;"></div>
              <div class="corp-field">
                <label for="corp-ext-paid">دفعة التمديد الآن (اختياري - ر.س)</label>
                <input id="corp-ext-paid" type="number" min="0" step="0.01" value="0">
              </div>
              <div class="corp-field">
                <label for="corp-ext-method">وسيلة الدفع</label>
                <select id="corp-ext-method">
                  <option value="نقداً">نقداً</option>
                  <option value="بطاقة / مدى">بطاقة / مدى</option>
                  <option value="تحويل بنكي">تحويل بنكي</option>
                </select>
              </div>
            </div>
            <div class="corp-modal-footer">
              <button type="button" class="btn btn-secondary" data-corp-close="corp-extend-modal">إلغاء</button>
              <button type="submit" id="corp-ext-submit-btn" class="btn btn-primary">تأكيد تمديد جميع الغرف النشطة</button>
            </div>
          </form>
        </div>
      </div>

      <!-- F. Consolidated Multi-Room Invoice Modal (Daily & Monthly Letterheads Only, Zero VAT) -->
      <div id="corp-invoice-modal" class="corp-modal-backdrop" dir="rtl">
        <div class="corp-modal-card" style="max-width: 960px;">
          <div class="corp-modal-header">
            <div>
              <h3 style="margin:0; font-size:1.08rem; font-weight:800; color:#0f172a;">🧾 السند والفاتورة الموحدة (متعدد الغرف)</h3>
              <p id="corp-inv-subtitle" style="margin:2px 0 0; font-size:0.78rem; color:#64748b;"></p>
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <select id="corp-inv-brand-profile" title="اختيار ترويسة الفاتورة (يومي أو شهري)" style="padding:5px 10px; border:1px solid #cbd5e1; border-radius:8px; font-size:0.78rem; font-weight:700; color:#1e293b; background:#ffffff;">
                <option value="daily">اسم الفندق (يومي)</option>
                <option value="monthly">اسم المؤسسة (شهري)</option>
              </select>
              <button type="button" id="corp-inv-btn-print" class="btn btn-sm btn-secondary">🖨️ طباعة</button>
              <button type="button" id="corp-inv-btn-preview" class="btn btn-sm btn-secondary">معاينة</button>
              <button type="button" id="corp-inv-btn-pdf" class="btn btn-sm btn-primary">تصدير PDF</button>
              <button type="button" id="corp-inv-btn-whatsapp" class="btn btn-sm btn-secondary" style="color:#047857; border-color:#a7f3d0; background:#ecfdf5;">واتساب</button>
              <button type="button" class="btn btn-sm btn-secondary" data-corp-close="corp-invoice-modal">✕</button>
            </div>
          </div>
          <!-- Smart Receipt Cycle Tabs Bar (Shown only when group has > 1 separate billing cycles/extensions) -->
          <div id="corp-inv-tabs-bar" style="display:none; padding:10px 18px; background:#f8fafc; border-bottom:1px solid #e2e8f0; flex-direction:column; gap:6px; flex-shrink:0;">
            <div id="corp-inv-tabs-container" style="display:flex; gap:6px; flex-wrap:wrap;"></div>
            <div id="corp-inv-active-tab-indicator" style="font-size:0.76rem; color:#475569; font-weight:600;"></div>
          </div>
          <div id="corp-invoice-printable" class="corp-modal-body" style="background:#f1f5f9;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(host);
    bindModalListeners();
  }

  let modalTopZ = 100060;

  function showModal(id) {
    ensureModalsMounted();
    const el = document.getElementById(id);
    if (el) {
      modalTopZ += 10;
      el.style.zIndex = String(modalTopZ);
      if (el.parentElement) el.parentElement.appendChild(el);
      el.style.display = 'flex';
    }
  }

  function hideModal(id) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }

  // =========================================================================
  // 2. GUEST LOOKUP, AUTO-FILL & BAN INDICATOR INSIDE MULTI-ROOM BOOKING MODAL
  // =========================================================================
  function highlightGroupField(el) {
    if (!el || !el.classList) return;
    el.classList.add('input-autofill-highlight');
    setTimeout(() => el.classList.remove('input-autofill-highlight'), 1600);
  }

  function formatArabicStaysCount(stays) {
    const n = parseInt(stays, 10) || 0;
    if (n <= 0) return 'عميل مسجل';
    if (n === 1) return 'إقامة سابقة واحدة';
    if (n === 2) return 'إقامتان سابقتان';
    if (n >= 3 && n <= 10) return `${n} إقامات سابقة`;
    return `${n} إقامة سابقة`;
  }

  function applyNationalityToGroupForm(nationality) {
    const natSel = document.getElementById('grp-bk-guest-nationality');
    const natCustom = document.getElementById('grp-bk-guest-nationality-custom');
    const nat = String(nationality || 'سعودي').trim() || 'سعودي';
    if (!natSel) return;
    if (GROUP_NATIONALITIES.includes(nat)) {
      natSel.value = nat;
      if (natCustom) { natCustom.value = ''; natCustom.style.display = 'none'; }
    } else {
      natSel.value = 'أخرى';
      if (natCustom) { natCustom.value = nat; natCustom.style.display = 'block'; }
    }
  }

  function normalizeArabicDigits(val) {
    return String(val || '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  }

  function applySelectedPrimaryGuest(guest, options = {}) {
    const { triggeredBy = 'search', silent = false } = options || {};
    const nameEl = document.getElementById('grp-bk-guest-name');
    const phoneEl = document.getElementById('grp-bk-guest-phone');
    const idEl = document.getElementById('grp-bk-guest-id');
    const natSel = document.getElementById('grp-bk-guest-nationality');
    const badge = document.getElementById('grp-bk-linked-badge');
    const banBanner = document.getElementById('grp-bk-ban-banner');
    const banText = document.getElementById('grp-bk-ban-text');
    const overrideWrap = document.getElementById('grp-bk-ban-override-wrap');
    const overrideChk = document.getElementById('grp-bk-ban-override');

    if (overrideChk) overrideChk.checked = false;

    if (!guest) {
      State.selectedPrimaryGuest = null;
      State.lastAutoFilledGuestId = null;
      if (badge) badge.style.display = 'none';
      if (banBanner) banBanner.style.display = 'none';
      return;
    }

    const isFullFill = triggeredBy === 'search' || triggeredBy === 'preselect';
    const isDraftFill = triggeredBy === 'draft';
    const curNameVal = nameEl ? nameEl.value.trim() : '';
    const draftHasDifferentName = isDraftFill && curNameVal && guest.name && curNameVal !== guest.name;
    const isNewMatch = guest.id !== State.lastAutoFilledGuestId;

    State.selectedPrimaryGuest = draftHasDifferentName ? null : guest;
    State.lastAutoFilledGuestId = guest.id || null;

    State.isProgrammaticGuestFill = true;
    try {
      if (nameEl && !draftHasDifferentName && (isFullFill || (!isDraftFill && isNewMatch) || !curNameVal) && guest.name) {
        nameEl.value = guest.name;
        highlightGroupField(nameEl);
      }
      if (phoneEl && (isFullFill || triggeredBy === 'id' || !phoneEl.value.trim())) {
        if (guest.phone || isFullFill) {
          phoneEl.value = guest.phone || '';
          if (guest.phone) highlightGroupField(phoneEl);
        }
      }
      if (idEl && (isFullFill || triggeredBy === 'phone' || !idEl.value.trim())) {
        if (guest.id_number || isFullFill) {
          idEl.value = guest.id_number || '';
          if (guest.id_number) highlightGroupField(idEl);
        }
      }
      if (guest.nationality && (!draftHasDifferentName)) {
        applyNationalityToGroupForm(guest.nationality);
        highlightGroupField(natSel);
      } else if (isFullFill) {
        applyNationalityToGroupForm('سعودي');
      }
    } finally {
      State.isProgrammaticGuestFill = false;
    }

    const staysCount = parseInt(guest.total_stays, 10) || 0;
    const staysLabel = formatArabicStaysCount(staysCount);

    if (badge) {
      if (!draftHasDifferentName) {
        badge.textContent = staysCount > 0
          ? `✓ تم جلب بيانات العميل #${guest.id} (${staysLabel})`
          : `✓ مرتبط ببطاقة العميل #${guest.id}`;
        badge.style.display = 'inline-block';
      } else {
        badge.style.display = 'none';
      }
    }

    const isBanned = Number(guest.is_banned) === 1;
    if (banBanner) {
      if (isBanned) {
        if (banText) {
          banText.textContent = `⚠️ تنبيه: العميل (${guest.name}) محظور حالياً — السبب: ${guest.ban_reason || 'غير محدد'}.`;
        }
        const isAdmin = App?.State?.currentUser?.role === 'Admin';
        if (overrideWrap) overrideWrap.style.display = isAdmin ? 'inline-flex' : 'none';
        banBanner.style.display = 'block';
      } else {
        banBanner.style.display = 'none';
      }
    }

    if (!silent && (triggeredBy === 'id' || triggeredBy === 'phone') && isNewMatch) {
      if (staysCount > 0) {
        toast(`مرحباً بعودته! تم التعرف على العميل السابق "${guest.name}" (${staysLabel}) وملء بياناته تلقائياً.`, 'success');
      } else {
        toast(`تم استرجاع بيانات العميل المسجل "${guest.name}" تلقائياً.`, 'info');
      }
    }
  }

  async function handleGroupGuestAutofill(triggeredBy) {
    const phoneEl = document.getElementById('grp-bk-guest-phone');
    const idEl = document.getElementById('grp-bk-guest-id');
    const phoneVal = normalizeArabicDigits(phoneEl ? phoneEl.value.trim() : '');
    const idVal = normalizeArabicDigits(idEl ? idEl.value.trim() : '');

    if (triggeredBy === 'id' && idVal.length < 4) return;
    if (triggeredBy === 'phone' && phoneVal.length < 4) return;
    if (triggeredBy === 'draft' && idVal.length < 4 && phoneVal.length < 4) return;

    const reqId = ++State.guestAutofillReqId;
    try {
      let queryPayload;
      if (triggeredBy === 'id') {
        queryPayload = { phone: '', id_number: idVal };
      } else if (triggeredBy === 'phone') {
        queryPayload = { phone: phoneVal, id_number: '' };
      } else {
        queryPayload = { phone: phoneVal, id_number: idVal };
      }

      const res = await window.api.searchGuest(queryPayload);
      if (reqId !== State.guestAutofillReqId) return;

      if (res && res.success && res.guest) {
        applySelectedPrimaryGuest(res.guest, {
          triggeredBy,
          silent: triggeredBy === 'draft'
        });
      }
    } catch (_) {
      // Non-fatal lookup failure; staff can continue manual entry.
    }
  }

  function hideGuestSuggestions() {
    const box = document.getElementById('grp-bk-guest-suggestions');
    if (box) {
      box.style.display = 'none';
      box.innerHTML = '';
    }
  }

  async function runGuestSearchLookup(query) {
    const q = normalizeArabicDigits(String(query || '').trim());
    const box = document.getElementById('grp-bk-guest-suggestions');
    if (!box) return;
    if (q.length < 2) {
      hideGuestSuggestions();
      return;
    }
    const reqId = ++State.guestSearchReqId;
    try {
      let list = [];
      if (typeof window.api.getGuestsPaginated === 'function') {
        const res = await window.api.getGuestsPaginated({ search: q, page: 1, limit: 10 });
        if (reqId !== State.guestSearchReqId) return;
        list = res?.success && Array.isArray(res.data) ? res.data : [];
      } else if (typeof window.api.getAllGuests === 'function') {
        const res = await window.api.getAllGuests({ search: q, page: 1, limit: 10 });
        if (reqId !== State.guestSearchReqId) return;
        list = res?.success && Array.isArray(res.data) ? res.data : [];
      } else if (typeof window.api.searchGuest === 'function') {
        const res = await window.api.searchGuest(q);
        if (reqId !== State.guestSearchReqId) return;
        if (res?.success && res.guest) list = [res.guest];
        else if (res?.success && Array.isArray(res.data)) list = res.data;
      }

      if (!list.length) {
        box.innerHTML = '<div style="padding:10px 12px; font-size:0.8rem; color:#64748b; text-align:center;">لا توجد نتائج مطابقة — يمكنك إدخال بيانات العميل الجديد مباشرة.</div>';
        box._items = [];
        box.style.display = 'block';
        return;
      }
      box.innerHTML = list.slice(0, 8).map((g, idx) => {
        const stays = parseInt(g.total_stays, 10) || 0;
        const staysMeta = stays > 0 ? ` • ${formatArabicStaysCount(stays)}` : '';
        return `
        <button type="button" class="grp-guest-suggestion-item" data-guest-pick-idx="${idx}">
          <div>
            <div style="font-weight:800; color:#0f172a;">
              ${esc(g.name)}
              ${Number(g.is_banned) === 1 ? '<span class="badge badge-danger" style="font-size:0.68rem; margin-right:5px;">محظور</span>' : ''}
            </div>
            <div style="font-size:0.74rem; color:#64748b;">
              ${g.phone ? `<bdi dir="ltr">${esc(g.phone)}</bdi>` : ''}${g.id_number ? ` • هوية: <bdi dir="ltr">${esc(g.id_number)}</bdi>` : ''}${g.nationality ? ` • ${esc(g.nationality)}` : ''}${staysMeta}
            </div>
          </div>
          <span style="font-size:0.74rem; font-weight:700; color:#1d4ed8;">اختيار</span>
        </button>
      `;
      }).join('');
      box._items = list.slice(0, 8);
      box.style.display = 'block';
    } catch (_) {
      hideGuestSuggestions();
    }
  }

  // =========================================================================
  // 3. CREATE MULTI-ROOM BOOKING MODAL
  // =========================================================================
  async function openMultiRoomBookingModal(preselectedGuestOrDraft = null) {
    ensureModalsMounted();
    State.bookingRoomsMap.clear();
    State.selectedPrimaryGuest = null;
    State.lastAutoFilledGuestId = null;

    const roomsRes = await window.api.getAllRooms();
    const allRooms = roomsRes?.success ? (roomsRes.data || []) : [];
    App.State.roomsCache = allRooms;

    const today = getBizToday();
    document.getElementById('grp-bk-guest-search').value = '';
    hideGuestSuggestions();
    document.getElementById('grp-bk-guest-name').value = '';
    document.getElementById('grp-bk-guest-phone').value = '';
    document.getElementById('grp-bk-guest-id').value = '';
    const natSel = document.getElementById('grp-bk-guest-nationality');
    const natCustom = document.getElementById('grp-bk-guest-nationality-custom');
    if (natSel) natSel.value = 'سعودي';
    if (natCustom) { natCustom.value = ''; natCustom.style.display = 'none'; }
    applySelectedPrimaryGuest(null);

    document.getElementById('corp-bk-type').value = 'عادي';
    document.getElementById('corp-bk-checkin').value = today;
    document.getElementById('corp-bk-checkout').value = addDaysIso(today, 1);
    document.getElementById('corp-bk-months').value = '1';
    document.getElementById('corp-bk-discount').value = '0';
    document.getElementById('corp-bk-discount-reason').value = '';
    document.getElementById('corp-bk-paid').value = '0';
    document.getElementById('corp-bk-deposit').value = '0';
    document.getElementById('corp-bk-paymethod').value = 'نقداً';
    document.getElementById('corp-bk-notes').value = '';
    document.getElementById('corp-bk-per-room-guests').checked = false;
    document.getElementById('corp-bk-room-search').value = '';

    const isDraft = Boolean(preselectedGuestOrDraft && typeof preselectedGuestOrDraft === 'object' && preselectedGuestOrDraft.isDraft);
    let transferredRoomNumber = null;

    if (isDraft) {
      const d = preselectedGuestOrDraft;
      if (d.bookingType) document.getElementById('corp-bk-type').value = d.bookingType;
      if (d.checkInDate) document.getElementById('corp-bk-checkin').value = d.checkInDate;
      if (d.checkOutDate) document.getElementById('corp-bk-checkout').value = d.checkOutDate;
      if (d.monthsCount) document.getElementById('corp-bk-months').value = String(Math.max(1, parseInt(d.monthsCount, 10) || 1));
      if (Number(d.discountAmount) > 0) document.getElementById('corp-bk-discount').value = String(d.discountAmount);
      if (d.discountReason) document.getElementById('corp-bk-discount-reason').value = d.discountReason;
      if (Number(d.paidAmount) > 0) document.getElementById('corp-bk-paid').value = String(d.paidAmount);
      if (Number(d.depositAmount) > 0) document.getElementById('corp-bk-deposit').value = String(d.depositAmount);
      if (d.paymentMethod) document.getElementById('corp-bk-paymethod').value = d.paymentMethod;

      if (d.guestName) document.getElementById('grp-bk-guest-name').value = d.guestName;
      if (d.guestPhone) document.getElementById('grp-bk-guest-phone').value = d.guestPhone;
      if (d.guestIdNumber) document.getElementById('grp-bk-guest-id').value = d.guestIdNumber;
      if (d.guestNationality) applyNationalityToGroupForm(d.guestNationality);
    } else if (preselectedGuestOrDraft && typeof preselectedGuestOrDraft === 'object') {
      applySelectedPrimaryGuest(preselectedGuestOrDraft, { triggeredBy: 'preselect', silent: true });
    }

    syncBookingTypeVisibility();

    // Carry over selected room (and custom rate) from normal booking modal AFTER syncBookingTypeVisibility
    if (isDraft && preselectedGuestOrDraft.roomId) {
      const rm = allRooms.find((r) => Number(r.id) === Number(preselectedGuestOrDraft.roomId));
      if (rm) {
        const type = document.getElementById('corp-bk-type')?.value || 'عادي';
        const defaultRate = type === 'حجز شهري' ? Number(rm.monthly_price || 0) : Number(rm.price_per_night || 0);
        const rateToUse = (preselectedGuestOrDraft.customRate !== null && preselectedGuestOrDraft.customRate !== undefined && Number(preselectedGuestOrDraft.customRate) >= 0)
          ? Number(preselectedGuestOrDraft.customRate)
          : defaultRate;
        State.bookingRoomsMap.set(rm.id, {
          room: rm,
          customRate: rateToUse,
          guestName: '',
          guestIdNumber: '',
          guestNationality: getDefaultGroupNationality()
        });
        transferredRoomNumber = rm.room_number;
      }
    }

    renderBookingRoomPicker(allRooms);
    renderSelectedRoomsTable();
    showModal('corp-booking-modal');

    if (isDraft && (preselectedGuestOrDraft.guestIdNumber || preselectedGuestOrDraft.guestPhone)) {
      handleGroupGuestAutofill('draft');
    }

    if (isDraft) {
      if (transferredRoomNumber) {
        toast(`تم نقل بيانات الحجز (غرفة ${transferredRoomNumber}) إلى الحجز متعدد الغرف — يمكنك اختيار الغرف الإضافية الآن.`, 'info');
      } else {
        toast('تم تحويلك إلى الحجز متعدد الغرف — اختر الغرف المطلوبة لإصدار فاتورة موحدة.', 'info');
      }
      setTimeout(() => {
        const targetFocus = document.getElementById('grp-bk-guest-name')?.value.trim()
          ? document.getElementById('corp-bk-room-search')
          : document.getElementById('grp-bk-guest-name');
        targetFocus?.focus();
      }, 40);
    } else {
      setTimeout(() => document.getElementById('grp-bk-guest-name')?.focus(), 40);
    }
  }

  function syncBookingTypeVisibility() {
    const type = document.getElementById('corp-bk-type')?.value || 'عادي';
    const outWrap = document.getElementById('corp-bk-checkout-wrap');
    const monthsWrap = document.getElementById('corp-bk-months-wrap');
    const checkInVal = document.getElementById('corp-bk-checkin')?.value || getBizToday();
    const checkOutEl = document.getElementById('corp-bk-checkout');

    if (outWrap) outWrap.style.display = (type === 'حجز شهري' || type === 'استخدام يومي') ? 'none' : 'flex';
    if (monthsWrap) monthsWrap.style.display = type === 'حجز شهري' ? 'flex' : 'none';
    if (type === 'استخدام يومي' && checkOutEl) checkOutEl.value = checkInVal;
    if (type === 'عادي' && checkOutEl && (!checkOutEl.value || checkOutEl.value <= checkInVal)) {
      checkOutEl.value = addDaysIso(checkInVal, 1);
    }

    for (const entry of State.bookingRoomsMap.values()) {
      entry.customRate = type === 'حجز شهري'
        ? Number(entry.room.monthly_price || 0)
        : Number(entry.room.price_per_night || 0);
    }
    renderSelectedRoomsTable();
  }

  function renderBookingRoomPicker(roomsList) {
    const picker = document.getElementById('corp-bk-room-picker');
    if (!picker) return;
    const allRooms = roomsList || App.State.roomsCache || [];
    const q = String(document.getElementById('corp-bk-room-search')?.value || '').trim().toLowerCase();
    const availableOnly = Boolean(document.getElementById('corp-bk-available-only')?.checked);
    const type = document.getElementById('corp-bk-type')?.value || 'عادي';

    const statusOrder = { 'متاحة': 0, 'تنظيف': 1, 'محجوزة': 2, 'مشغولة': 3, 'صيانة': 4 };
    const filtered = allRooms
      .filter((rm) => {
        if (availableOnly && !State.bookingRoomsMap.has(rm.id) && rm.status !== 'متاحة' && rm.status !== 'تنظيف') {
          return false;
        }
        if (!q) return true;
        return `${rm.room_number} ${rm.type}`.toLowerCase().includes(q);
      })
      .sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9) || String(a.room_number).localeCompare(String(b.room_number), 'en', { numeric: true }));

    if (filtered.length === 0) {
      picker.innerHTML = '<div style="grid-column:1 / -1; text-align:center; padding:16px; color:#64748b; font-size:0.84rem;">لا توجد غرف مطابقة للفلتر الحالي. يمكنك إلغاء خيار «إظهار الغرف المتاحة فقط» لعرض جميع الغرف (مثل الحجوزات المستقبلية).</div>';
      return;
    }

    picker.innerHTML = filtered.map((rm) => {
      const selected = State.bookingRoomsMap.has(rm.id);
      const isUnavailableNow = rm.status === 'مشغولة' || rm.status === 'صيانة';
      const rateDisplay = type === 'حجز شهري'
        ? (rm.monthly_price ? `${fmtMoney(rm.monthly_price)} / شهر` : 'غير محدد شهرياً')
        : `${fmtMoney(rm.price_per_night)} / ليلة`;

      return `
        <div class="corp-room-option ${selected ? 'selected' : ''} ${isUnavailableNow ? 'unavailable' : ''}" data-pick-room-id="${rm.id}">
          <div class="corp-room-option-top">
            <strong style="font-size:0.92rem; color:#0f172a;">غرفة ${esc(rm.room_number)}</strong>
            <span style="font-size:0.72rem; font-weight:700; padding:2px 6px; border-radius:6px; background:${rm.status === 'متاحة' ? '#dcfce7; color:#166534' : (rm.status === 'تنظيف' ? '#fef3c7; color:#92400e' : '#fee2e2; color:#991b1b')};">${esc(rm.status)}</span>
          </div>
          <div style="font-size:0.76rem; color:#64748b;">${esc(rm.type)}</div>
          <div style="font-size:0.8rem; font-weight:700; color:#1e3a8a;">${rateDisplay}</div>
        </div>
      `;
    }).join('');
  }

  function computeSelectedRoomTotal(entry) {
    const type = document.getElementById('corp-bk-type')?.value || 'عادي';
    const rate = Math.max(0, Number(entry.customRate || 0));
    if (type === 'حجز شهري') {
      const months = Math.max(1, parseInt(document.getElementById('corp-bk-months')?.value || '1', 10) || 1);
      return grpRoundMoney(rate * months);
    }
    if (type === 'استخدام يومي') return grpRoundMoney(rate);
    if (type === 'عقد مفتوح') return 0;
    const checkIn = document.getElementById('corp-bk-checkin')?.value || getBizToday();
    const checkOut = document.getElementById('corp-bk-checkout')?.value || addDaysIso(checkIn, 1);
    return grpRoundMoney(diffNights(checkIn, checkOut) * rate);
  }

  function renderSelectedRoomsTable() {
    const wrap = document.getElementById('corp-bk-selected-wrap');
    const tbody = document.getElementById('corp-bk-selected-tbody');
    const countEl = document.getElementById('corp-bk-selected-count');
    const perRoom = Boolean(document.getElementById('corp-bk-per-room-guests')?.checked);

    if (countEl) countEl.textContent = String(State.bookingRoomsMap.size);
    document.querySelectorAll('.corp-per-room-col').forEach((th) => {
      th.style.display = perRoom ? '' : 'none';
    });

    if (State.bookingRoomsMap.size === 0) {
      if (wrap) wrap.style.display = 'none';
      if (tbody) tbody.innerHTML = '';
      updateGroupBookingSummary();
      return;
    }

    if (wrap) wrap.style.display = 'block';
    const rows = Array.from(State.bookingRoomsMap.values());
    tbody.innerHTML = rows.map((entry) => {
      const subtotal = computeSelectedRoomTotal(entry);
      return `
        <tr data-sel-room-id="${entry.room.id}">
          <td><strong>غرفة ${esc(entry.room.room_number)}</strong></td>
          <td style="font-size:0.78rem; color:#475569;">${esc(entry.room.type)}</td>
          <td>
            <input type="number" class="corp-inline-input corp-sel-rate" data-room-id="${entry.room.id}" min="0" step="0.01" value="${entry.customRate}">
          </td>
          <td style="display:${perRoom ? '' : 'none'};">
            <input type="text" class="corp-inline-input corp-sel-guest-name" data-room-id="${entry.room.id}" placeholder="اسم المقيم بالغرفة" value="${esc(entry.guestName || '')}">
          </td>
          <td style="display:${perRoom ? '' : 'none'};">
            <input type="text" class="corp-inline-input corp-sel-guest-id" data-room-id="${entry.room.id}" dir="ltr" placeholder="هوية / جواز" value="${esc(entry.guestIdNumber || '')}">
          </td>
          <td style="display:${perRoom ? '' : 'none'};">
            <select class="corp-inline-input corp-sel-guest-nationality" data-room-id="${entry.room.id}">
              ${buildNationalityOptionsHtml(entry.guestNationality || getDefaultGroupNationality())}
            </select>
          </td>
          <td class="corp-sel-row-total" style="font-weight:800; color:#1e3a8a; white-space:nowrap;">${fmtMoney(subtotal)} ر.س</td>
          <td style="text-align:center;">
            <button type="button" class="btn btn-sm btn-secondary corp-remove-sel-room" data-room-id="${entry.room.id}" title="إزالة الغرفة">✕</button>
          </td>
        </tr>
      `;
    }).join('');

    updateGroupBookingSummary();
  }

  function updateGroupBookingSummary() {
    const entries = Array.from(State.bookingRoomsMap.values());
    const gross = grpRoundMoney(entries.reduce((sum, entry) => sum + computeSelectedRoomTotal(entry), 0));
    const discount = Math.max(0, grpRoundMoney(document.getElementById('corp-bk-discount')?.value || 0));
    const net = Math.max(0, grpRoundMoney(gross - discount));
    const paid = Math.max(0, grpRoundMoney(document.getElementById('corp-bk-paid')?.value || 0));
    const rem = Math.max(0, grpRoundMoney(net - paid));

    const setEl = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    setEl('corp-sum-rooms', String(entries.length));
    setEl('corp-sum-gross', `${fmtMoney(gross)} ر.س`);
    setEl('corp-sum-discount', `${fmtMoney(discount)} ر.س`);
    setEl('corp-sum-net', `${fmtMoney(net)} ر.س`);
    setEl('corp-sum-rem', `${fmtMoney(rem)} ر.س`);
  }

  // =========================================================================
  // 4. GROUP FOLIO MODAL (View Rooms, Receipts, Add Room, Pay, Extend, Checkout, Cancel)
  // =========================================================================
  async function openGroupFolioModal(groupId) {
    ensureModalsMounted();
    const res = await window.api.getReservationGroupById(groupId);
    if (!res?.success || !res.data) {
      toast(res?.error || 'تعذر تحميل تفاصيل الحجز متعدد الغرف.', 'error');
      return;
    }
    State.currentGroupDetail = res.data;
    if (!App.State.roomsCache || !App.State.roomsCache.length) {
      try {
        const rr = await window.api.getAllRooms();
        if (rr?.success) App.State.roomsCache = rr.data || [];
      } catch (_) {}
    }
    renderGroupFolioModal();
    showModal('corp-folio-modal');
  }

  function renderGroupFolioModal() {
    const detail = State.currentGroupDetail;
    if (!detail) return;
    const { group, primaryGuest, rooms, groupPayments, individualPayments, financials } = detail;

    document.getElementById('corp-folio-title').textContent = `🛏️ ${primaryGuest?.name || 'عميل'} — ${group.group_code}`;
    document.getElementById('corp-folio-subtitle').textContent =
      `${primaryGuest?.phone ? `جوال: ${primaryGuest.phone} • ` : ''}${primaryGuest?.nationality ? `${primaryGuest.nationality} • ` : ''}النوع: ${group.booking_type} • ${financials.totalRoomsCount} غرف`;

    const allRoomsList = App.State.roomsCache || [];
    const availableRoomsToAdd = allRoomsList.filter((rm) => rm.status === 'متاحة' || rm.status === 'تنظيف');

    const body = document.getElementById('corp-folio-body');
    body.innerHTML = `
      <div class="corp-folio-kpis">
        <div class="corp-folio-kpi">
          <div class="corp-folio-kpi-label">إجمالي الفاتورة الموحدة</div>
          <div class="corp-folio-kpi-val" style="color:#1e3a8a;">${fmtMoney(financials.grandTotal)} ر.س</div>
        </div>
        <div class="corp-folio-kpi">
          <div class="corp-folio-kpi-label">إجمالي المدفوع</div>
          <div class="corp-folio-kpi-val" style="color:#047857;">${fmtMoney(financials.totalPaid)} ر.س</div>
        </div>
        <div class="corp-folio-kpi">
          <div class="corp-folio-kpi-label">الرصيد المتبقي</div>
          <div class="corp-folio-kpi-val" style="color:${financials.remainingBalance > 0 ? '#dc2626' : '#047857'};">${fmtMoney(financials.remainingBalance)} ر.س</div>
        </div>
        <div class="corp-folio-kpi">
          <div class="corp-folio-kpi-label">التأمين المحتجز</div>
          <div class="corp-folio-kpi-val" style="color:#b45309;">${fmtMoney(financials.totalDeposit)} ر.س</div>
        </div>
        <div class="corp-folio-kpi">
          <div class="corp-folio-kpi-label">حالة المجموعة</div>
          <div class="corp-folio-kpi-val" style="font-size:0.9rem;">${statusBadgeHtml(group.status)} ${paymentBadgeHtml(financials.paymentStatus)}</div>
        </div>
      </div>

      <!-- Rooms List -->
      <div style="margin-bottom:16px;">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; flex-wrap:wrap;">
          <h4 style="margin:0; font-size:0.95rem; color:#0f172a;">الغرف المشمولة في المجموعة (${rooms.length})</h4>
          ${group.status === 'مؤكد' && availableRoomsToAdd.length > 0 ? `
            <div style="display:flex; gap:6px; align-items:center;">
              <select id="corp-folio-add-room-select" style="padding:5px 8px; border:1px solid #cbd5e1; border-radius:6px; font-size:0.82rem;">
                <option value="">-- إضافة غرفة متاحة للمجموعة --</option>
                ${availableRoomsToAdd.map((rm) => `<option value="${rm.id}">غرفة ${esc(rm.room_number)} (${esc(rm.type)}) - ${fmtMoney(rm.price_per_night)} ر.س</option>`).join('')}
              </select>
              <button type="button" id="corp-folio-btn-add-room" class="btn btn-sm btn-secondary">+ إلحاق غرفة</button>
            </div>
          ` : ''}
        </div>
        <div style="border:1px solid #e2e8f0; border-radius:10px; overflow:hidden;">
          <table class="corp-selected-rooms-table">
            <thead>
              <tr>
                <th>الحجز</th>
                <th>الغرفة</th>
                <th>المقيم</th>
                <th>الفترة</th>
                <th>الإجمالي</th>
                <th>المدفوع</th>
                <th>المتبقي</th>
                <th>الحالة</th>
              </tr>
            </thead>
            <tbody>
              ${rooms.map((r) => `
                <tr>
                  <td>#${r.id}</td>
                  <td><strong>غرفة ${esc(r.room_number)}</strong><div style="font-size:0.72rem; color:#64748b;">${esc(r.room_type)}</div></td>
                  <td>
                    <div>${esc(r.guest_name)}${r.guest_nationality ? ` <span style="display:inline-block; font-size:0.7rem; font-weight:700; color:#475569; background:#f1f5f9; border:1px solid #e2e8f0; border-radius:999px; padding:1px 7px; margin-right:4px;">${esc(r.guest_nationality)}</span>` : ''}</div>
                    ${r.guest_phone ? `<div style="margin-top:2px;"><bdi class="corp-phone-bdi" style="font-size:0.72rem; font-weight:600; color:#64748b;" dir="ltr">${esc(r.guest_phone)}</bdi></div>` : ''}
                  </td>
                  <td style="font-size:0.78rem;"><bdi dir="ltr">${esc(r.check_in_date)}</bdi> ← <bdi dir="ltr">${esc(r.check_out_date || 'مفتوح')}</bdi></td>
                  <td style="font-weight:700;">${fmtMoney(r.effective_total)} ر.س</td>
                  <td style="color:#047857; font-weight:700;">${fmtMoney(r.ledger_paid_amount)}</td>
                  <td style="color:${r.remaining_balance > 0 ? '#dc2626' : '#047857'}; font-weight:700;">${fmtMoney(r.remaining_balance)}</td>
                  <td>${statusBadgeHtml(r.status)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Master Payment Receipts -->
      <div>
        <h4 style="margin:0 0 8px; font-size:0.95rem; color:#0f172a;">سجل سندات القبض الموحدة (${groupPayments.length})</h4>
        ${groupPayments.length === 0 && individualPayments.length === 0 ? `
          <div style="padding:14px; text-align:center; color:#64748b; background:#f8fafc; border-radius:8px; border:1px dashed #cbd5e1; font-size:0.84rem;">لم يتم تسجيل أي دفعات لهذه المجموعة بعد.</div>
        ` : `
          <div style="border:1px solid #e2e8f0; border-radius:10px; overflow:hidden;">
            <table class="corp-selected-rooms-table">
              <thead>
                <tr>
                  <th>رقم السند</th>
                  <th>المبلغ</th>
                  <th>الوسيلة</th>
                  <th>التاريخ</th>
                  <th>الموظف</th>
                  <th>البيان</th>
                </tr>
              </thead>
              <tbody>
                ${groupPayments.map((gp) => `
                  <tr>
                    <td style="font-family:monospace; font-weight:700; color:#1e3a8a;"><bdi dir="ltr">${esc(gp.master_receipt_number)}</bdi></td>
                    <td style="font-weight:800; color:${Number(gp.amount) < 0 ? '#dc2626' : '#047857'};">${fmtMoney(gp.amount)} ر.س</td>
                    <td>${esc(gp.payment_method)}</td>
                    <td dir="ltr" style="font-size:0.78rem;">${esc(gp.business_date || String(gp.payment_date || '').slice(0, 10))}</td>
                    <td>${esc(gp.staff_username || '-')}</td>
                    <td style="font-size:0.78rem;">${esc(gp.notes || '-')}</td>
                  </tr>
                `).join('')}
                ${individualPayments.map((p) => `
                  <tr style="background:#fafafa;">
                    <td style="font-family:monospace;"><bdi dir="ltr">${esc(p.receipt_number)}</bdi> <small style="color:#64748b;">(غرفة ${esc(p.room_number)})</small></td>
                    <td style="font-weight:700; color:${Number(p.amount) < 0 ? '#dc2626' : '#047857'};">${fmtMoney(p.amount)} ر.س</td>
                    <td>${esc(p.payment_method)}</td>
                    <td dir="ltr" style="font-size:0.78rem;">${esc(p.business_date || String(p.payment_date || '').slice(0, 10))}</td>
                    <td>${esc(p.staff_username || '-')}</td>
                    <td style="font-size:0.78rem;">${esc(p.notes || '-')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;

    const footer = document.getElementById('corp-folio-footer');
    const hasActive = financials.activeRoomsCount > 0;
    const canExtend = hasActive && group.booking_type !== 'عقد مفتوح' && group.booking_type !== 'استخدام يومي';
    const hasOwnerGuest = Boolean(primaryGuest?.id);

    footer.innerHTML = `
      <button type="button" class="btn btn-primary" data-folio-action="invoice">🧾 الفاتورة الموحدة للمجموعة</button>
      ${hasOwnerGuest ? '<button type="button" class="btn btn-secondary" data-folio-action="guest-statement" style="color:#1e3a8a; border-color:#bfdbfe; background:#eff6ff; font-weight:700;">📄 كشف حساب العميل</button>' : ''}
      ${group.status !== 'ملغي' && (financials.remainingBalance > 0.005 || group.booking_type === 'عقد مفتوح') ? '<button type="button" class="btn btn-secondary" data-folio-action="payment">💳 تسجيل دفعة للمجموعة</button>' : ''}
      ${canExtend ? '<button type="button" class="btn btn-secondary" data-folio-action="extend">📅 تمديد المجموعة</button>' : ''}
      ${hasActive ? '<button type="button" class="btn btn-primary" style="background:#047857; border-color:#047857;" data-folio-action="checkout">🚪 تسوية ومغادرة المجموعة</button>' : ''}
      ${hasActive ? '<button type="button" class="btn btn-secondary" style="color:#dc2626; border-color:#fecaca; background:#fef2f2;" data-folio-action="cancel">✕ إلغاء المجموعة</button>' : ''}
      <button type="button" class="btn btn-secondary" data-corp-close="corp-folio-modal">إغلاق</button>
    `;
  }

  // =========================================================================
  // 5. CONSOLIDATED MULTI-ROOM INVOICE MODAL (Daily & Monthly Profiles Only, Zero VAT)
  // =========================================================================
  async function openGroupInvoiceModal(groupId) {
    ensureModalsMounted();
    const res = await window.api.getGroupInvoiceData(groupId);
    if (!res?.success || !res.data) {
      toast(res?.error || 'تعذر تحميل الفاتورة الموحدة.', 'error');
      return;
    }
    State.currentInvoiceData = res.data;
    State.invoiceCycleIndex = -1;
    State.invoiceHeaderProfile = res.data.group?.booking_type === 'حجز شهري' ? 'monthly' : 'daily';
    try {
      const policiesRes = await window.api.getReceiptStayPolicies();
      State.invoicePolicies = (policiesRes?.success && Array.isArray(policiesRes.data)) ? policiesRes.data : [];
    } catch (_) {
      State.invoicePolicies = [];
    }
    const brandSel = document.getElementById('corp-inv-brand-profile');
    if (brandSel) brandSel.value = State.invoiceHeaderProfile;
    renderConsolidatedInvoiceHtml();
    showModal('corp-invoice-modal');
  }

  function formatGroupDurationArabic(bookingType, monthsCount, nights) {
    if (bookingType === 'حجز شهري') {
      const m = parseInt(monthsCount, 10) || 1;
      if (m === 1) return 'شهر';
      if (m === 2) return 'شهران';
      if (m >= 3 && m <= 10) return `${m} أشهر`;
      return `${m} شهراً`;
    }
    if (bookingType === 'استخدام يومي') return 'استخدام يومي';
    if (bookingType === 'عقد مفتوح') return `${nights || 1} ${nights === 1 ? 'ليلة' : 'ليالٍ'} (مفتوح)`;
    const n = Math.max(1, parseInt(nights, 10) || 1);
    return `${n} ${n === 1 ? 'ليلة' : 'ليالٍ'}`;
  }

  function getGroupLetterheadProfile(brand) {
    const mode = State.invoiceHeaderProfile === 'monthly' ? 'monthly' : 'daily';
    if (mode === 'monthly') {
      return {
        placeName: brand.companyAr || brand.nameAr || 'مؤسسة مكتب شمس المنازل للخدمات العقارية',
        address: brand.monthlyAddress || brand.address || 'الخبر - الثقبة',
        postalCode: brand.monthlyPostalCode || brand.postalCode || '34625',
        phone: brand.monthlyPhone || brand.phone || '0560631783',
        crNumber: brand.monthlyCrNumber || brand.crNumber || ''
      };
    }
    return {
      placeName: brand.nameAr || 'ريحانة للوحدات السكنية',
      address: brand.address || 'الخبر - الثقبة',
      postalCode: brand.postalCode || '34625',
      phone: brand.phone || '0560631783',
      crNumber: brand.crNumber || ''
    };
  }

  function renderConsolidatedInvoiceHtml() {
    const data = State.currentInvoiceData;
    if (!data) return;
    const {
      group,
      invoiceNumber,
      primaryGuest,
      rooms,
      groupPayments = [],
      individualPayments = [],
      depositMovements = [],
      billingCycles = [],
      financials
    } = data;

    const brand = App?.Helpers?.getActiveBrand ? App.Helpers.getActiveBrand() : {
      nameAr: 'ريحانة للوحدات السكنية',
      companyAr: 'مؤسسة مكتب شمس المنازل للخدمات العقارية',
      crNumber: '7038955915',
      address: 'الخبر - الثقبة',
      postalCode: '34625',
      phone: '0560631783',
      seal: 'assets/seal.svg',
      signature: 'assets/signature.svg',
      showSeal: true,
      showSignature: true
    };

    const isMonthly = group.booking_type === 'حجز شهري';
    const isCancelled = group.status === 'ملغي';
    const hasMultipleCycles = Array.isArray(billingCycles) && billingCycles.length > 1;
    const useMonthlyHeader = State.invoiceHeaderProfile === 'monthly';

    const tabsBar = document.getElementById('corp-inv-tabs-bar');
    const tabsContainer = document.getElementById('corp-inv-tabs-container');
    const tabIndicator = document.getElementById('corp-inv-active-tab-indicator');

    if (tabsBar) {
      tabsBar.style.display = hasMultipleCycles ? 'flex' : 'none';
    }
    if (hasMultipleCycles && tabsContainer) {
      const tabs = [
        ...billingCycles.map((cyc, idx) => ({ index: idx, label: `سند ${cyc.title}` })),
        { index: -1, label: 'كشف الحساب المجمع للكل' }
      ];
      tabsContainer.innerHTML = tabs.map((t) => `
        <button type="button" data-corp-cycle-index="${t.index}"
          style="border:1px solid ${State.invoiceCycleIndex === t.index ? '#4338ca' : '#cbd5e1'}; background:${State.invoiceCycleIndex === t.index ? '#eef2ff' : '#ffffff'}; color:${State.invoiceCycleIndex === t.index ? '#3730a3' : '#475569'}; padding:6px 12px; border-radius:7px; font:inherit; font-size:0.78rem; font-weight:700; cursor:pointer;">
          ${esc(t.label)}
        </button>
      `).join('');
    }

    const isSingleCycleView = hasMultipleCycles && State.invoiceCycleIndex >= 0 && State.invoiceCycleIndex < billingCycles.length;
    const activeCycle = isSingleCycleView ? billingCycles[State.invoiceCycleIndex] : null;

    if (tabIndicator && hasMultipleCycles) {
      tabIndicator.textContent = isSingleCycleView && activeCycle
        ? `معاينة: سند ${activeCycle.title} (${activeCycle.startDate} إلى ${activeCycle.endDate || 'مفتوح'})`
        : `معاينة: كشف الحساب المجمع الشامل لجميع الفترات (${billingCycles.length} فترات / ${rooms.length} وحدات)`;
    }

    const subtitleEl = document.getElementById('corp-inv-subtitle');
    if (subtitleEl) {
      subtitleEl.textContent = `${invoiceNumber} • ${primaryGuest?.name || ''} • ${rooms.length} وحدات`;
    }

    const letterhead = getGroupLetterheadProfile(brand);
    const tz = App?.Helpers?.getHotelTimezone ? App.Helpers.getHotelTimezone() : 'Asia/Riyadh';
    const nowParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    const np = Object.fromEntries(nowParts.filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
    const printDate = `${np.year}-${np.month}-${np.day}`;
    const printTime = `${np.hour}:${np.minute}`;

    const displayedPolicies = (State.invoicePolicies || [])
      .map((val) => String(val || '').trim())
      .filter(Boolean)
      .filter((_, idx) => isMonthly || idx !== 2)
      .slice(0, 7);

    const displayDocNumber = isSingleCycleView && activeCycle
      ? (activeCycle.receipts?.[0]?.master_receipt_number || `${invoiceNumber}-C${activeCycle.cycleIndex}`)
      : invoiceNumber;
    const displayDocBadge = isCancelled
      ? 'سند حجز ملغي'
      : (isSingleCycleView && activeCycle
        ? `سند ${activeCycle.title}`
        : (isMonthly ? 'سند إقامة شهري موحد' : 'سند حجز متعدد الغرف'));

    const displayCheckIn = isSingleCycleView && activeCycle ? activeCycle.startDate : group.check_in_date;
    const displayCheckOut = isSingleCycleView && activeCycle ? (activeCycle.endDate || 'مفتوح') : (group.check_out_date || 'مفتوح');
    const displayPaymentStatus = isSingleCycleView && activeCycle ? activeCycle.paymentStatus : financials.paymentStatus;
    const displayGross = isSingleCycleView && activeCycle ? activeCycle.grossAmount : financials.grossSubtotal;
    const displayDiscount = isSingleCycleView && activeCycle ? activeCycle.discountAmount : financials.totalDiscount;
    const displayLateFees = isSingleCycleView ? 0 : financials.totalLateFees;
    const displayNetTotal = isSingleCycleView && activeCycle ? activeCycle.netAmount : financials.grandTotal;
    const displayPaid = isSingleCycleView && activeCycle ? activeCycle.paidAmount : financials.totalPaid;
    const displayRemaining = isSingleCycleView && activeCycle ? activeCycle.remainingBalance : financials.remainingBalance;
    const displayCredit = isSingleCycleView ? 0 : financials.creditBalance;
    const displayRefunded = isSingleCycleView ? 0 : financials.totalRefunded;
    const displayDeposit = isSingleCycleView ? 0 : financials.totalDeposit;

    const displayedReceipts = isSingleCycleView && activeCycle
      ? (activeCycle.receipts || []).map((gp) => ({
        no: gp.master_receipt_number,
        date: gp.business_date || String(gp.payment_date || '').slice(0, 10),
        method: gp.payment_method,
        amount: gp.allocated_amount !== undefined ? gp.allocated_amount : gp.amount,
        notes: gp.notes || `دفعة ${activeCycle.title}`
      }))
      : [
        ...groupPayments.map((gp) => ({
          no: gp.master_receipt_number,
          date: gp.business_date || String(gp.payment_date || '').slice(0, 10),
          method: gp.payment_method,
          amount: gp.amount,
          notes: gp.notes || 'دفعة موحدة للمجموعة'
        })),
        ...individualPayments.map((p) => ({
          no: `${p.receipt_number} (وحدة ${p.room_number})`,
          date: p.business_date || String(p.payment_date || '').slice(0, 10),
          method: p.payment_method,
          amount: p.amount,
          notes: p.notes || 'دفعة فردية'
        }))
      ];

    const paymentMethodsUsed = [...new Set(displayedReceipts.map((r) => r.method).filter(Boolean))];
    const displayPaymentMethodText = paymentMethodsUsed.length ? paymentMethodsUsed.join(' / ') : (rooms[0]?.payment_method || 'نقداً');
    const displayReceiptNumbersList = displayedReceipts.map((r) => r.no).filter(Boolean).join('، ');

    let itemsRowsHtml = '';
    if (isSingleCycleView && activeCycle) {
      const cycRooms = Array.isArray(activeCycle.rooms) ? activeCycle.rooms : [];
      itemsRowsHtml = cycRooms.map((cr) => {
        const rowCancelled = Boolean(cr.isCancelled);
        const durText = cr.monthsCount > 0
          ? formatGroupDurationArabic('حجز شهري', cr.monthsCount, cr.nights)
          : formatGroupDurationArabic('عادي', 0, cr.nights);
        return `
          <tr style="border-bottom:1px solid #e2e8f0; ${rowCancelled ? 'background:#fff8f8;' : ''}">
            <td style="padding:10px 12px;">
              <div style="font-weight:700; color:#1e293b;">إقامة سكنية - وحدة ${esc(cr.roomNumber)} (${esc(activeCycle.title)})</div>
              <div style="font-size:0.78rem; color:#64748b; margin-top:2px;">
                ${rowCancelled
                  ? '<span style="color:#dc2626; font-weight:700;">(وحدة ملغاة ولا توجد رسوم مستحقة عليها في هذه الفترة)</span>'
                  : `نوع الوحدة: ${esc(cr.roomType || 'عادية')}${cr.guestName && cr.guestName !== primaryGuest?.name ? ` | المقيم: ${esc(cr.guestName)}` : ''} | الفترة: <bdi dir="ltr">${esc(cr.checkInDate)}</bdi> إلى <bdi dir="ltr">${esc(cr.checkOutDate || 'مفتوح')}</bdi>`}
              </div>
            </td>
            <td style="padding:10px 12px; text-align:center; color:#475569;">${rowCancelled ? '0.00 ر.س' : `${fmtMoney(cr.rate)} ر.س`}</td>
            <td style="padding:10px 12px; text-align:center; font-weight:700; color:#475569;">${rowCancelled ? 'ملغي' : esc(durText)}</td>
            <td style="padding:10px 12px; text-align:left; font-weight:800; color:#1e1b4b;">${fmtMoney(rowCancelled ? 0 : cr.grossAmount)} ر.س</td>
          </tr>
        `;
      }).join('');
    } else {
      itemsRowsHtml = rooms.map((r) => {
        const rowCancelled = r.status === 'ملغي';
        const durText = (r.booking_type === 'حجز شهري' && r.checkout_policy === 'actual')
          ? `${r.nights} ${r.nights === 1 ? 'ليلة' : 'ليالٍ'} (فعلي)`
          : formatGroupDurationArabic(r.booking_type, r.monthly_months_count, r.nights);
        const guestSuffix = (r.guest_name && r.guest_name !== primaryGuest?.name) ? ` | المقيم: ${esc(r.guest_name)}` : '';
        return `
          <tr style="border-bottom:1px solid #e2e8f0; ${rowCancelled ? 'background:#fff8f8;' : ''}">
            <td style="padding:10px 12px;">
              <div style="font-weight:700; color:#1e293b;">إقامة سكنية - وحدة ${esc(r.room_number)}</div>
              <div style="font-size:0.78rem; color:#64748b; margin-top:2px;">
                ${rowCancelled
                  ? '<span style="color:#dc2626; font-weight:700;">(وحدة ملغاة ولا توجد رسوم إقامة مستحقة عليها)</span>'
                  : `نوع الوحدة: ${esc(r.room_type || 'عادية')}${guestSuffix} | من <bdi dir="ltr">${esc(r.check_in_date)}</bdi> إلى <bdi dir="ltr">${esc(r.check_out_date || 'مفتوح')}</bdi>`}
              </div>
            </td>
            <td style="padding:10px 12px; text-align:center; color:#475569;">${rowCancelled ? '0.00 ر.س' : `${fmtMoney(r.effective_rate)} ر.س`}</td>
            <td style="padding:10px 12px; text-align:center; font-weight:700; color:#475569;">${rowCancelled ? 'ملغي' : esc(durText)}</td>
            <td style="padding:10px 12px; text-align:left; font-weight:800; color:#1e1b4b;">${fmtMoney(rowCancelled ? 0 : r.gross_amount)} ر.س</td>
          </tr>
        `;
      }).join('');
    }

    if (displayDiscount > 0 && !isCancelled) {
      itemsRowsHtml += `
        <tr style="background:#f8fafc; border-bottom:1px solid #e2e8f0;">
          <td style="padding:9px 12px;">
            <div style="font-weight:700; color:#334155;">خصم وتخفيض معتمد${group.group_discount_reason ? ` (${esc(group.group_discount_reason)})` : ''}</div>
            <div style="font-size:0.75rem; color:#64748b;">تخفيض ممنوح على إجمالي قيمة إقامة المجموعة</div>
          </td>
          <td style="padding:9px 12px; text-align:center; color:#475569;">-</td>
          <td style="padding:9px 12px; text-align:center; color:#475569;">-</td>
          <td style="padding:9px 12px; text-align:left; font-weight:800; color:#334155;" dir="ltr">- ${fmtMoney(displayDiscount)} ر.س</td>
        </tr>
      `;
    }

    if (displayLateFees > 0 && !isCancelled) {
      itemsRowsHtml += `
        <tr style="background:#fff7ed; border-bottom:1px solid #ffedd5;">
          <td style="padding:9px 12px;">
            <div style="font-weight:700; color:#c2410c;">مبلغ إضافي لتأخير المغادرة</div>
            <div style="font-size:0.75rem; color:#ea580c;">رسوم تأخير مغادرة معتمدة عند التسوية</div>
          </td>
          <td style="padding:9px 12px; text-align:center; color:#ea580c;">-</td>
          <td style="padding:9px 12px; text-align:center; color:#ea580c;">-</td>
          <td style="padding:9px 12px; text-align:left; font-weight:800; color:#c2410c;" dir="ltr">+ ${fmtMoney(displayLateFees)} ر.س</td>
        </tr>
      `;
    }

    if (displayDeposit > 0 && !isCancelled) {
      itemsRowsHtml += `
        <tr style="background:#fdf4ff; border-bottom:1px solid #fae8ff;">
          <td style="padding:9px 12px;">
            <div style="font-weight:700; color:#701a75;">رصيد التأمين المسجل (Deposit Balance)</div>
            <div style="font-size:0.75rem; color:#64748b;">مبلغ محفوظ للتأمين ويتطلب تسوية عند المغادرة</div>
          </td>
          <td style="padding:9px 12px; text-align:center;">-</td>
          <td style="padding:9px 12px; text-align:center;">-</td>
          <td style="padding:9px 12px; text-align:left; font-weight:700; color:#701a75;">${fmtMoney(displayDeposit)} ر.س</td>
        </tr>
      `;
    }

    const receiptStyles = `
      <style>
        .receipt-document{box-sizing:border-box;width:100%;max-width:100%;min-height:0;padding:18px;border:1px solid #dbe3ec;border-radius:12px;background:#fff;color:#0f172a;display:flex;flex-direction:column;gap:12px;font:13px/1.45 "Segoe UI",Tahoma,"Cairo",Arial,sans-serif;direction:rtl;text-align:right;overflow-wrap:anywhere}
        .receipt-document *{box-sizing:border-box}
        .receipt-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:0 0 12px;margin:0;border-bottom:2px solid #e2e8f0}
        .receipt-header h2{font-size:18px;font-weight:800;color:#1e293b;margin:0 0 5px}
        .receipt-details-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;padding:0 0 12px;margin:0;border-bottom:2px solid #e2e8f0}
        .receipt-details-grid h3{font-size:13px;font-weight:800;color:#1e293b;margin:0 0 6px;padding-bottom:5px;border-bottom:1px solid #e2e8f0}
        .receipt-details-grid>div>div{font-size:12px;line-height:1.6;color:#334155}
        .receipt-details-grid strong{color:#64748b}
        .receipt-items-table{width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed;word-break:break-word}
        .receipt-items-table th,.receipt-items-table td{padding:7px 8px}
        .receipt-payment-notice{display:flex;justify-content:space-between;gap:12px;padding-top:8px;border-top:1px solid #e2e8f0;color:#475569;font-size:12px;flex-wrap:wrap}
        .receipt-summary-row{display:flex;align-items:stretch;gap:12px;break-inside:avoid;page-break-inside:avoid}
        .receipt-policy-card{flex:0 0 60%;min-width:0;border:1px solid #dbe3ec;border-radius:9px;background:#f8fafc;padding:10px 12px}
        .receipt-policy-card h3{margin:0 0 6px;padding-bottom:5px;border-bottom:1px solid #e2e8f0;color:#334155;font-size:13px;font-weight:800}
        .receipt-policy-card ol{margin:0;padding:0;color:#475569;font-size:10px;line-height:1.45;list-style:none}
        .receipt-policy-card li{display:flex;gap:5px;padding:0 0 2px}
        .receipt-policy-number{flex:0 0 15px;color:#64748b;font-weight:700;text-align:left}
        .receipt-totals-card{flex:1;min-width:0;border:1px solid #e2e8f0;border-radius:9px;background:#f8fafc;padding:10px 12px;font-size:12px;break-inside:avoid;page-break-inside:avoid}
        .receipt-total-line{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:0 0 5px;color:#475569}
        .receipt-total-line>span:last-child{color:#1e293b;font-weight:700;white-space:nowrap}
        .receipt-total-discount{padding:3px 5px;border-radius:5px;background:#f1f5f9;color:#334155}
        .receipt-total-net{padding-top:5px;border-top:1px solid #e2e8f0;color:#0f172a;font-weight:800}
        .receipt-total-paid{color:#047831;font-weight:700}
        .receipt-total-remaining{padding:6px 5px 0;border-top:1px dashed #cbd5e1;font-weight:800}
        .receipt-signature-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;text-align:center;break-inside:avoid;page-break-inside:avoid}
        .receipt-signature-monthly{grid-template-columns:repeat(3,minmax(0,1fr))}
        .receipt-signature-cell{min-width:0;display:flex;flex-direction:column;align-items:center;gap:5px;color:#334155;font-size:12px}
        .receipt-signature-line{width:70%;height:38px;border-bottom:1px dashed #94a3b8;display:flex;align-items:center;justify-content:center}
        .receipt-staff-signature-line img{max-width:100%;max-height:100%;object-fit:contain}
        .receipt-seal{display:block;width:165px;height:100px;object-fit:contain}
        .receipt-receiver-signature small{max-width:100%;color:#64748b;font-size:11px;line-height:1.35}
        .receipt-deposit-movements{margin-top:0;padding-top:8px;border-top:1px solid #e2e8f0;break-inside:avoid;page-break-inside:avoid}
        .receipt-deposit-movements h4{margin:0 0 5px;font-size:12px;font-weight:800}
        .receipt-deposit-movements table{width:100%;border-collapse:collapse;font-size:11.5px}
        .receipt-deposit-movements th,.receipt-deposit-movements td{padding:5px 6px}
        @page{size:A4;margin:10mm}
        @media print{
          html,body{width:100%;height:auto;margin:0!important;padding:0!important;overflow:visible!important}
          *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}
          .receipt-document{width:100%;max-width:100%;padding:0;border:0;border-radius:0;box-shadow:none;gap:6px;font-size:10pt;line-height:1.35}
          .receipt-summary-row{display:grid!important;grid-template-columns:minmax(0,3fr) minmax(0,2fr)!important;gap:8px!important}
          .receipt-signature-row{display:grid!important;gap:8px!important}
          .receipt-seal{width:150px!important;height:92px!important}
        }
      </style>
    `;

    const fitFn = App?.Helpers?.fitReceiptToA4Page;
    const printFitScript = fitFn
      ? `<script>(function(){window.prepareReceiptForPrint=function(){const receipt=document.querySelector('.receipt-document');return receipt?(${fitFn.toString()})(receipt):null;};window.addEventListener('beforeprint',window.prepareReceiptForPrint);})();</script>`
      : '';

    const displayedRoomsForHeader = isSingleCycleView && activeCycle && Array.isArray(activeCycle.rooms)
      ? activeCycle.rooms.filter((cr) => !cr.isCancelled).map((cr) => cr.roomNumber)
      : rooms.filter((r) => r.status !== 'ملغي' || isCancelled).map((r) => r.room_number);
    const roomNumbersSummary = displayedRoomsForHeader.join('، ');
    const displayedRoomsCount = displayedRoomsForHeader.length;
    const depositLabels = { collected: 'استلام', reconciled: 'مطابقة رصيد قديم', refunded: 'رد', applied: 'تسوية على الإقامة', retained: 'احتفاظ' };

    const html = `
      ${receiptStyles}
      ${printFitScript}
      <div class="receipt-document" dir="rtl">
        ${isMonthly ? `
          <div style="text-align:center; margin:4px 0 8px; display:flex; flex-direction:column; align-items:center;">
            <h1 style="font-family:'Cairo','Tajawal',sans-serif; font-size:1.55rem; font-weight:700; color:#1e293b; margin:0 0 6px;">عقد إيجار متعدد الوحدات</h1>
            <div style="height:3px; width:110px; background-color:#94a3b8; border-radius:2px;"></div>
          </div>
        ` : ''}

        <!-- Top Header: Place / Brand Info (Right) + Receipt Info Card (Left) -->
        <div class="receipt-header">
          <div>
            <h2>${esc(letterhead.placeName)}</h2>
            <div style="font-size:12px; color:#64748b; line-height:1.55;">
              ${letterhead.address ? `<div>العنوان: ${esc(letterhead.address)}</div>` : ''}
              ${letterhead.postalCode ? `<div>الرمز البريدي: ${esc(letterhead.postalCode)}</div>` : ''}
              ${letterhead.phone ? `<div>هاتف الاستقبال: <bdi dir="ltr">${esc(letterhead.phone)}</bdi></div>` : ''}
              ${letterhead.crNumber ? `<div>الرقم الموحد: <bdi dir="ltr">${esc(letterhead.crNumber)}</bdi></div>` : ''}
            </div>
          </div>
          <div style="background:#eff6ff; border:1px solid #dbeafe; border-radius:10px; padding:10px 14px; text-align:right; min-width:215px;">
            <div style="display:inline-block; background:#dbeafe; color:#1e40af; padding:3px 10px; border-radius:6px; font-size:0.82rem; font-weight:800; margin-bottom:6px;">
              ${esc(displayDocBadge)}
            </div>
            <div style="font-size:12px; color:#475569; line-height:1.6;">
              <div><span style="font-weight:700; color:#1e293b;">${isMonthly ? 'رقم مستند الإقامة:' : 'رقم السند:'}</span> <span style="font-family:monospace; color:#4338ca; font-weight:700;" dir="ltr">${esc(displayDocNumber)}</span></div>
              <div><span style="font-weight:700; color:#1e293b;">رقم المجموعة:</span> <span style="font-family:monospace; color:#334155; font-weight:700;" dir="ltr">${esc(group.group_code)}</span></div>
              <div>تاريخ الإصدار: <bdi dir="ltr">${esc(printDate)}</bdi></div>
              <div>الوقت: <bdi dir="ltr">${esc(printTime)}</bdi></div>
            </div>
            <div style="margin-top:6px;">
              ${isCancelled ? '<span class="badge badge-cancelled" style="font-size:0.78rem; padding:3px 8px;">حجز ملغي</span>' : paymentBadgeHtml(displayPaymentStatus)}
            </div>
          </div>
        </div>

        <!-- 2-Column Details Grid: Customer Info + Stay Details -->
        <div class="receipt-details-grid">
          <div>
            <h3>بيانات العميل / صاحب الحجز (Customer Details)</h3>
            <div>
              <div><strong>اسم العميل:</strong> ${esc(primaryGuest?.name || '-')}</div>
              <div><strong>رقم الجوال:</strong> <bdi dir="ltr">${esc(primaryGuest?.phone || '-')}</bdi></div>
              ${primaryGuest?.id_number ? `<div><strong>رقم الهوية / الجواز:</strong> <bdi dir="ltr">${esc(primaryGuest.id_number)}</bdi></div>` : ''}
              <div><strong>الجنسية:</strong> ${esc(primaryGuest?.nationality || 'سعودي')}</div>
            </div>
          </div>
          <div>
            <h3>بيانات الإقامة والوحدات (Stay Details)</h3>
            <div>
              <div><strong>عدد الوحدات:</strong> ${displayedRoomsCount} وحدات (${esc(roomNumbersSummary || '-')})</div>
              <div><strong>نوع الحجز:</strong> ${esc(group.booking_type || 'عادي')}</div>
              <div><strong>تاريخ الوصول:</strong> <bdi dir="ltr">${esc(displayCheckIn || '-')}</bdi></div>
              <div><strong>تاريخ المغادرة:</strong> <bdi dir="ltr">${esc(displayCheckOut || 'مفتوح')}</bdi></div>
            </div>
          </div>
        </div>

        <!-- 4-Column Items Table -->
        <div class="receipt-items-wrap">
          <table class="receipt-items-table">
            <colgroup>
              <col style="width:48%;">
              <col style="width:18%;">
              <col style="width:14%;">
              <col style="width:20%;">
            </colgroup>
            <thead>
              <tr style="background:#1e1b4b; color:#ffffff;">
                <th style="text-align:right; border-radius:0 8px 0 0; font-weight:700;">الوصف والخدمة</th>
                <th style="text-align:center; font-weight:700;">${isMonthly ? 'سعر الشهر' : 'سعر الليلة / اليوم'}</th>
                <th style="text-align:center; font-weight:700;">المدة</th>
                <th style="text-align:left; border-radius:8px 0 0 0; font-weight:700;">المجموع</th>
              </tr>
            </thead>
            <tbody>
              ${itemsRowsHtml}
            </tbody>
          </table>
        </div>

        <!-- Payment Notice Bar -->
        <div class="receipt-payment-notice">
          <div>
            <span style="font-weight:700; color:#1e293b;">طريقة السداد:</span>
            <span style="color:#475569; margin-right:4px;">${esc(displayPaymentMethodText)}</span>
            ${displayReceiptNumbersList ? `<span style="margin-right:10px; color:#334155;">| <strong>سندات القبض:</strong> <bdi dir="ltr">${esc(displayReceiptNumbersList)}</bdi></span>` : ''}
          </div>
          <div>${isSingleCycleView ? 'هذا مستند مستقل لفترة السداد المحددة.' : 'هذا المستند سند استلام رسمي ومعتمد'}</div>
        </div>

        <!-- Side-by-Side Policies (60%) + Totals Card (40%) — ZERO VAT -->
        <div class="receipt-summary-row" dir="rtl">
          <section class="receipt-policy-card" aria-label="سياسة الإقامة والشروط">
            <h3>سياسة الإقامة والشروط</h3>
            <ol>
              ${displayedPolicies.length
                ? displayedPolicies.map((pol, idx) => `<li><span class="receipt-policy-number" dir="ltr">${idx + 1}.</span><span>${esc(pol)}</span></li>`).join('')
                : '<li><span class="receipt-policy-number" dir="ltr">1.</span><span>يلتزم العميل بسداد قيمة الإقامة والوحدات وفق الشروط المتفق عليها.</span></li>'}
            </ol>
          </section>
          <div class="receipt-totals-card">
            ${(displayDiscount > 0 || isMonthly) && !isCancelled ? `
              <div class="receipt-total-line">
                <span>المجموع قبل الخصم:</span>
                <span dir="ltr">${fmtMoney(displayGross)} ر.س</span>
              </div>
              <div class="receipt-total-line receipt-total-discount">
                <span>الخصم المعتمد:</span>
                <span dir="ltr">- ${fmtMoney(displayDiscount)} ر.س</span>
              </div>
            ` : ''}
            ${displayLateFees > 0 && !isCancelled ? `
              <div class="receipt-total-line">
                <span>رسوم تأخير المغادرة:</span>
                <span dir="ltr">+ ${fmtMoney(displayLateFees)} ر.س</span>
              </div>
            ` : ''}
            <div class="receipt-total-line receipt-total-net">
              <span>الإجمالي الصافي:</span>
              <span dir="ltr">${fmtMoney(isCancelled ? 0 : displayNetTotal)} ر.س</span>
            </div>
            ${displayRefunded > 0 ? `
              <div class="receipt-total-line">
                <span>المبلغ المسترد:</span>
                <span dir="ltr">- ${fmtMoney(displayRefunded)} ر.س</span>
              </div>
            ` : ''}
            <div class="receipt-total-line receipt-total-paid">
              <span>${displayRefunded > 0 ? 'صافي المدفوع:' : 'المبلغ المدفوع:'}</span>
              <span dir="ltr">${fmtMoney(displayPaid)} ر.س</span>
            </div>
            <div class="receipt-total-line receipt-total-remaining" style="color:${isCancelled ? '#05963d' : (displayCredit > 0 ? '#1d4ed8' : (displayRemaining > 0 ? '#dc2626' : '#05963d'))};">
              <span>${isCancelled ? 'المبلغ المتبقي:' : (displayCredit > 0 ? 'رصيد دائن للعميل:' : 'المبلغ المتبقي:')}</span>
              <span dir="ltr">${fmtMoney(isCancelled ? 0 : (displayCredit > 0 ? displayCredit : displayRemaining))} ر.س</span>
            </div>
          </div>
        </div>

        <!-- Signatures Row: 'monthly' shows institutional seal; 'daily' shows Manager + Customer signatures ONLY -->
        <div class="receipt-signature-row ${useMonthlyHeader ? 'receipt-signature-monthly' : ''}" dir="rtl">
          ${useMonthlyHeader ? `
            <div class="receipt-signature-cell">
              <strong>ختم المؤسسة</strong>
              ${(brand.showSeal !== false && brand.seal)
                ? `<img class="receipt-seal" src="${App?.Helpers?.resolveAssetPath ? App.Helpers.resolveAssetPath(brand.seal) : brand.seal}" alt="الختم">`
                : '<div style="height:50px; border:1px dashed #cbd5e1; border-radius:6px; margin:4px auto 0; width:130px; display:flex; align-items:center; justify-content:center; color:#94a3b8; font-size:0.75rem;">(ختم يدوي)</div>'}
            </div>
          ` : ''}
          <div class="receipt-signature-cell">
            <strong>${useMonthlyHeader ? 'توقيع الموظف' : 'توقيع المسؤول'}</strong>
            <div class="receipt-signature-line receipt-staff-signature-line">
              ${(useMonthlyHeader && brand.showSignature !== false && brand.signature)
                ? `<img src="${App?.Helpers?.resolveAssetPath ? App.Helpers.resolveAssetPath(brand.signature) : brand.signature}" alt="التوقيع">`
                : ''}
            </div>
          </div>
          <div class="receipt-signature-cell receipt-receiver-signature">
            <strong>${useMonthlyHeader ? 'توقيع المستأجر / العميل' : 'توقيع العميل'}</strong>
            <div class="receipt-signature-line"></div>
            <small>بتوقيعي أقر بالاطلاع على الشروط أعلاه والموافقة عليها.</small>
          </div>
        </div>

        ${displayedReceipts.length > 0 ? `
          <div class="receipt-deposit-movements">
            <h4 style="color:#1e3a8a;">سجل سندات القبض الموحدة</h4>
            <table>
              <thead>
                <tr style="background:#f1f5f9;">
                  <th style="text-align:right;">رقم السند</th>
                  <th style="text-align:center;">التاريخ</th>
                  <th style="text-align:center;">الوسيلة</th>
                  <th style="text-align:right;">البيان</th>
                  <th style="text-align:left;">المبلغ</th>
                </tr>
              </thead>
              <tbody>
                ${displayedReceipts.map((r) => `
                  <tr style="border-bottom:1px solid #e2e8f0;">
                    <td style="font-family:monospace; font-weight:700;"><bdi dir="ltr">${esc(r.no)}</bdi></td>
                    <td style="text-align:center;" dir="ltr">${esc(r.date)}</td>
                    <td style="text-align:center;">${esc(r.method)}</td>
                    <td>${esc(r.notes)}</td>
                    <td style="text-align:left; font-weight:800; color:${Number(r.amount) < 0 ? '#dc2626' : '#047857'};">${fmtMoney(r.amount)} ر.س</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : ''}

        ${!isSingleCycleView && depositMovements.length > 0 ? `
          <div class="receipt-deposit-movements" style="border-top-color:#ddd6fe;">
            <h4 style="color:#5b21b6;">سجل حركات التأمين</h4>
            <table>
              <thead>
                <tr style="background:#f5f3ff;">
                  <th style="text-align:right;">التاريخ</th>
                  <th style="text-align:center;">الوحدة</th>
                  <th style="text-align:center;">الحركة</th>
                  <th style="text-align:center;">المبلغ</th>
                  <th style="text-align:center;">الطريقة</th>
                  <th style="text-align:right;">السبب</th>
                </tr>
              </thead>
              <tbody>
                ${depositMovements.map((m) => `
                  <tr style="border-bottom:1px solid #ede9fe;">
                    <td dir="ltr">${esc(m.business_date || String(m.movement_date || '').slice(0, 10))}</td>
                    <td style="text-align:center; font-weight:700;">${esc(m.room_number)}</td>
                    <td style="text-align:center;">${depositLabels[m.movement_type] || esc(m.movement_type)}</td>
                    <td style="text-align:center; font-weight:700;">${fmtMoney(m.amount)} ر.س</td>
                    <td style="text-align:center;">${esc(m.payment_method || 'نقداً')}</td>
                    <td>${esc(m.reason || '')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : ''}
      </div>
    `;

    const container = document.getElementById('corp-invoice-printable');
    if (container) container.innerHTML = html;
  }

  // =========================================================================
  // 6. SUB-MODALS: PAYMENT, CHECKOUT, EXTEND
  // =========================================================================
  async function openGroupPaymentModal(groupId) {
    ensureModalsMounted();
    const res = await window.api.getReservationGroupById(groupId);
    if (!res?.success || !res.data) {
      toast(res?.error || 'تعذر تحميل بيانات المجموعة.', 'error');
      return;
    }
    State.currentGroupDetail = res.data;
    const { group, primaryGuest, financials } = res.data;
    document.getElementById('corp-pay-info').innerHTML = `
      <div><strong>${esc(primaryGuest?.name || '')}</strong> (${esc(group.group_code)})</div>
      <div style="margin-top:4px; color:#475569;">
        الإجمالي: <strong>${fmtMoney(financials.grandTotal)} ر.س</strong> •
        المدفوع: <strong style="color:#047857;">${fmtMoney(financials.totalPaid)} ر.س</strong> •
        المتبقي: <strong style="color:#dc2626;">${fmtMoney(financials.remainingBalance)} ر.س</strong>
      </div>
    `;
    const amtInput = document.getElementById('corp-pay-amount');
    amtInput.value = financials.remainingBalance > 0 ? String(financials.remainingBalance) : '';
    document.getElementById('corp-pay-notes').value = '';
    showModal('corp-payment-modal');
  }

  function getSelectedCheckoutMode() {
    const checked = document.querySelector('input[name="corp-co-mode"]:checked');
    return checked ? checked.value : 'contract';
  }

  function setSelectedCheckoutMode(mode) {
    const radio = document.querySelector(`input[name="corp-co-mode"][value="${mode}"]`);
    if (radio) radio.checked = true;
  }

  async function refreshCheckoutModalPreview(isInitialOpen = false) {
    if (!State.currentGroupDetail) return;
    const gid = State.currentGroupDetail.group.id;
    const lateCheckoutFee = Number(document.getElementById('corp-co-latefee')?.value || 0);
    const discountAmount = Number(document.getElementById('corp-co-discount')?.value || 0);
    const depositAction = document.getElementById('corp-co-deposit-action')?.value || 'refund';
    const selectedMode = isInitialOpen ? null : getSelectedCheckoutMode();
    const customInputEl = document.getElementById('corp-co-custom-total');
    const customTotalAmount = selectedMode === 'custom' && customInputEl && customInputEl.value !== ''
      ? Number(customInputEl.value)
      : null;

    const res = await window.api.previewGroupCheckout(gid, {
      lateCheckoutFee,
      discountAmount: selectedMode === 'custom' ? 0 : discountAmount,
      depositAction,
      settlementMode: selectedMode,
      checkoutPolicy: selectedMode === 'actual' ? 'actual' : (selectedMode === 'custom' ? 'custom' : 'contract'),
      customTotalAmount
    });
    if (!res?.success || !res.data) {
      if (res?.error) toast(res.error, 'error');
      return;
    }
    const p = res.data;
    const isAdmin = Boolean(p.canChoosePolicy);
    const activeMode = p.settlementMode || 'contract';
    setSelectedCheckoutMode(activeMode);

    const amtContractEl = document.getElementById('corp-co-mode-amt-contract');
    const amtActualEl = document.getElementById('corp-co-mode-amt-actual');
    const actualDescEl = document.getElementById('corp-co-mode-actual-desc');
    if (amtContractEl) amtContractEl.textContent = `${fmtMoney(p.originalContractTotal)} ر.س`;
    if (amtActualEl) amtActualEl.textContent = `${fmtMoney(p.actualStayTotal)} ر.س`;
    if (actualDescEl && p.activeRooms?.length) {
      const sampleDur = p.activeRooms[0]?.actual_duration_label || '';
      actualDescEl.textContent = sampleDur
        ? `(المدة الفعلية: ${sampleDur})`
        : '(أشهر مكتملة + أيام متبقية بسعر اليوم بحد أقصى شهر)';
    }

    const contractRadio = document.querySelector('input[name="corp-co-mode"][value="contract"]');
    const actualRadio = document.querySelector('input[name="corp-co-mode"][value="actual"]');
    const customRadio = document.querySelector('input[name="corp-co-mode"][value="custom"]');
    if (contractRadio) contractRadio.disabled = !isAdmin && activeMode !== 'contract';
    if (actualRadio) actualRadio.disabled = !isAdmin && activeMode !== 'actual';
    if (customRadio) customRadio.disabled = !isAdmin;

    const nonAdminNote = document.getElementById('corp-co-nonadmin-note');
    if (nonAdminNote) nonAdminNote.style.display = isAdmin ? 'none' : 'block';

    ['contract', 'actual', 'custom'].forEach((m) => {
      const lbl = document.getElementById(`corp-co-mode-opt-${m}`);
      if (!lbl) return;
      const isSel = activeMode === m;
      lbl.style.borderColor = isSel ? '#4338ca' : '#e2e8f0';
      lbl.style.background = isSel ? '#eef2ff' : '#ffffff';
      const radio = lbl.querySelector('input[type="radio"]');
      lbl.style.opacity = radio?.disabled ? '0.58' : '1';
    });

    const customWrap = document.getElementById('corp-co-custom-wrap');
    if (customWrap) customWrap.style.display = (activeMode === 'custom' && isAdmin) ? 'block' : 'none';
    if (activeMode === 'custom' && customInputEl && customInputEl.value === '') {
      customInputEl.value = String(p.actualStayTotal ?? p.originalContractTotal ?? 0);
    }

    document.querySelectorAll('.corp-co-admin-discount-field').forEach((el) => {
      el.style.display = (isAdmin && activeMode !== 'custom') ? 'flex' : 'none';
    });

    const policyReasonWrap = document.getElementById('corp-co-policy-reason-wrap');
    if (policyReasonWrap) {
      policyReasonWrap.style.display = (activeMode === 'actual' && p.hasMonthlyEarlyCheckout && isAdmin) ? 'flex' : 'none';
    }

    const banners = [];
    if (p.hasEarlyCheckout) {
      const modeHint = activeMode === 'custom'
        ? 'تم اختيار مبلغ تسوية مخصص متفق عليه.'
        : (activeMode === 'actual'
          ? `تم احتساب المدة الفعلية المستهلكة${p.totalBookingDiscountReverted > 0 ? ` (مع إلغاء خصم الحجز السابق بقيمة ${fmtMoney(p.totalBookingDiscountReverted)} ر.س)` : ''}.`
          : 'مغادرة مبكرة — يتم الاحتساب حالياً بقيمة العقد بالكامل. يمكنك التبديل أعلاه إلى «المدة الفعلية» أو «مبلغ تسوية مخصص».');
      banners.push(`<div style="margin-top:6px; padding:6px 10px; border-radius:8px; background:#eff6ff; border:1px solid #bfdbfe; color:#1e40af; font-size:0.8rem; font-weight:700;">⚡ ${esc(modeHint)}</div>`);
    }
    if (p.hasOverdueRooms) {
      banners.push('<div style="margin-top:6px; padding:6px 10px; border-radius:8px; background:#fff7ed; border:1px solid #fed7aa; color:#c2410c; font-size:0.8rem; font-weight:700;">⏰ توجد ليالٍ متأخرة بعد موعد المغادرة وتمت إضافتها تلقائياً للمستحق.</div>');
    }

    const diffFromContract = grpRoundMoney((p.originalContractTotal || 0) - (p.adjustedActiveTotal || 0));
    const savingsBadge = diffFromContract > 0.005
      ? ` <span style="background:#dcfce7; color:#166534; font-size:0.74rem; padding:2px 6px; border-radius:6px; font-weight:700;">تخفيض/تسوية: -${fmtMoney(diffFromContract)} ر.س</span>`
      : '';

    const settlementLine = p.refundDueFromOverpayment > 0.005
      ? `<div style="grid-column:1 / -1; padding:8px 10px; margin-top:4px; border-radius:8px; background:#eff6ff; border:1px solid #93c5fd; font-size:0.94rem; color:#1d4ed8;">مبلغ فائض يُسترد تلقائياً للعميل عند المغادرة: <strong>${fmtMoney(p.refundDueFromOverpayment)} ر.س</strong></div>`
      : `<div style="grid-column:1 / -1; padding:8px 10px; margin-top:4px; border-radius:8px; background:${p.netDueAtCheckout > 0 ? '#fef2f2' : '#ecfdf5'}; border:1px solid ${p.netDueAtCheckout > 0 ? '#fecaca' : '#a7f3d0'}; font-size:0.94rem;">صافي المستحق عند المغادرة: <strong style="color:${p.netDueAtCheckout > 0 ? '#dc2626' : '#047857'};">${fmtMoney(p.netDueAtCheckout)} ر.س</strong></div>`;

    document.getElementById('corp-co-summary').innerHTML = `
      <div><strong>${esc(p.guestName || '')}</strong> (${esc(p.groupCode)}) — <strong>${p.activeRoomsCount} غرف نشطة</strong></div>
      ${banners.join('')}
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-top:8px;">
        <div>قيمة العقد الأصلية: <strong dir="ltr">${fmtMoney(p.originalContractTotal)} ر.س</strong></div>
        <div>صافي التسوية النهائية: <strong dir="ltr" style="color:#0f172a;">${fmtMoney(p.adjustedActiveTotal)} ر.س</strong>${savingsBadge}</div>
        <div>المدفوع مسبقاً: <strong style="color:#047857;" dir="ltr">${fmtMoney(p.activePaid)} ر.س</strong></div>
        <div>التأمين (مُطبّق / مُسترد): <strong dir="ltr">${fmtMoney(p.depositApplied)}</strong> / <strong dir="ltr">${fmtMoney(p.depositRefunded)} ر.س</strong></div>
        ${settlementLine}
      </div>
    `;
    const paidWrap = document.getElementById('corp-co-paidnow-wrap');
    const deferredWrap = document.getElementById('corp-co-deferred-wrap');
    const hasDue = p.netDueAtCheckout > 0.005;
    if (paidWrap) paidWrap.style.display = hasDue ? 'flex' : 'none';
    if (deferredWrap) deferredWrap.style.display = hasDue ? 'flex' : 'none';
    const deferredChecked = Boolean(document.getElementById('corp-co-deferred')?.checked);
    document.getElementById('corp-co-paidnow').value = (!hasDue || deferredChecked) ? '0' : String(p.netDueAtCheckout);
  }

  async function openGroupCheckoutModal(groupId) {
    ensureModalsMounted();
    const res = await window.api.getReservationGroupById(groupId);
    if (!res?.success || !res.data) {
      toast(res?.error || 'تعذر تحميل بيانات المغادرة.', 'error');
      return;
    }
    State.currentGroupDetail = res.data;
    document.getElementById('corp-co-latefee').value = '0';
    document.getElementById('corp-co-discount').value = '0';
    document.getElementById('corp-co-discount-reason').value = '';
    document.getElementById('corp-co-deposit-action').value = 'refund';
    document.getElementById('corp-co-custom-total').value = '';
    document.getElementById('corp-co-custom-reason').value = '';
    document.getElementById('corp-co-policy-reason').value = '';
    document.getElementById('corp-co-deferred').checked = false;
    await refreshCheckoutModalPreview(true);
    showModal('corp-checkout-modal');
  }

  async function refreshExtendModalPreview() {
    if (!State.currentGroupDetail) return;
    const gid = State.currentGroupDetail.group.id;
    const isMonthly = State.currentGroupDetail.group.booking_type === 'حجز شهري';
    const mode = document.getElementById('corp-ext-mode')?.value || 'months';
    const previewEl = document.getElementById('corp-ext-preview');
    const submitBtn = document.getElementById('corp-ext-submit-btn');

    const payload = { groupId: gid };
    if (isMonthly && mode === 'months') {
      payload.extendMonths = Math.max(1, parseInt(document.getElementById('corp-ext-months')?.value || '1', 10) || 1);
    } else {
      payload.newCheckOutDate = document.getElementById('corp-ext-newdate')?.value || '';
    }

    const res = await window.api.previewGroupExtend(payload);
    if (!res?.success || !res.data) {
      if (previewEl) {
        previewEl.style.background = '#fef2f2';
        previewEl.style.borderColor = '#fecaca';
        previewEl.innerHTML = `<div style="color:#b91c1c; font-weight:700;">⚠️ ${esc(res?.error || 'يرجى التحقق من تاريخ التمديد.')}</div>`;
      }
      if (submitBtn) submitBtn.disabled = true;
      return;
    }

    const p = res.data;
    if (submitBtn) submitBtn.disabled = false;
    if (previewEl) {
      previewEl.style.background = '#eff6ff';
      previewEl.style.borderColor = '#bfdbfe';
      previewEl.innerHTML = `
        <div style="font-weight:800; color:#1e3a8a; margin-bottom:6px;">معاينة التمديد قبل التأكيد</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; color:#1e293b;">
          <div>تاريخ المغادرة الجديد: <strong dir="ltr">${esc(p.newCheckOutDate)}</strong></div>
          <div>المدة المضافة: <strong>${esc(p.extraDurationLabel)}</strong></div>
          <div>التكلفة المضافة: <strong style="color:#b45309;" dir="ltr">+ ${fmtMoney(p.totalAddedCost)} ر.س</strong></div>
          <div>الإجمالي الجديد: <strong style="color:#0f172a;" dir="ltr">${fmtMoney(p.newGroupTotal)} ر.س</strong></div>
          <div style="grid-column:1 / -1; padding-top:4px; border-top:1px dashed #93c5fd;">إجمالي المتبقي بعد التمديد: <strong style="color:#dc2626;" dir="ltr">${fmtMoney(p.remainingAfterExtend)} ر.س</strong></div>
        </div>
      `;
    }
  }

  function syncExtendModalFields() {
    const isMonthly = State.currentGroupDetail?.group?.booking_type === 'حجز شهري';
    const mode = document.getElementById('corp-ext-mode')?.value || 'months';
    const modeWrap = document.getElementById('corp-ext-mode-wrap');
    const monthsWrap = document.getElementById('corp-ext-months-wrap');
    const dateWrap = document.getElementById('corp-ext-date-wrap');
    if (modeWrap) modeWrap.style.display = isMonthly ? 'flex' : 'none';
    if (monthsWrap) monthsWrap.style.display = (isMonthly && mode === 'months') ? 'flex' : 'none';
    if (dateWrap) dateWrap.style.display = (!isMonthly || mode === 'date') ? 'flex' : 'none';
    refreshExtendModalPreview();
  }

  async function openGroupExtendModal(groupId) {
    ensureModalsMounted();
    const res = await window.api.getReservationGroupById(groupId);
    if (!res?.success || !res.data) {
      toast(res?.error || 'تعذر تحميل بيانات التمديد.', 'error');
      return;
    }
    State.currentGroupDetail = res.data;
    const { group, primaryGuest, rooms, financials } = res.data;
    const activeDates = (rooms || [])
      .filter((r) => r.status === 'مؤكد' && /^\d{4}-\d{2}-\d{2}/.test(String(r.check_out_date || '')))
      .map((r) => String(r.check_out_date).slice(0, 10))
      .sort();
    const fallbackOut = activeDates.length > 0 ? activeDates[activeDates.length - 1] : '';
    const currentOut = /^\d{4}-\d{2}-\d{2}/.test(String(group.check_out_date || ''))
      ? String(group.check_out_date).slice(0, 10)
      : (fallbackOut || getBizToday());

    document.getElementById('corp-ext-info').innerHTML = `
      <div><strong>${esc(primaryGuest?.name || '')}</strong> (${esc(group.group_code)})</div>
      <div style="margin-top:4px; color:#475569;">
        عدد الغرف النشطة: <strong>${financials.activeRoomsCount}</strong> • تاريخ المغادرة الحالي: <strong dir="ltr">${esc(currentOut || '-')}</strong>
      </div>
    `;
    document.getElementById('corp-ext-mode').value = 'months';
    document.getElementById('corp-ext-months').value = '1';
    const nextDay = addDaysIso(currentOut, 1);
    const dateInput = document.getElementById('corp-ext-newdate');
    dateInput.min = nextDay;
    dateInput.value = nextDay;
    document.getElementById('corp-ext-paid').value = '0';
    syncExtendModalFields();
    showModal('corp-extend-modal');
  }

  // =========================================================================
  // 7. EVENT BINDINGS
  // =========================================================================
  function bindModalListeners() {
    document.getElementById('group-modals-host')?.addEventListener('click', async (e) => {
      const closeBtn = e.target.closest('[data-corp-close]');
      if (closeBtn) {
        hideModal(closeBtn.dataset.corpClose);
        return;
      }

      // Guest suggestion pick
      const pickGuestBtn = e.target.closest('[data-guest-pick-idx]');
      if (pickGuestBtn) {
        const box = document.getElementById('grp-bk-guest-suggestions');
        const idx = parseInt(pickGuestBtn.dataset.guestPickIdx, 10);
        const picked = box?._items?.[idx];
        if (picked) {
          applySelectedPrimaryGuest(picked);
          document.getElementById('grp-bk-guest-search').value = '';
        }
        hideGuestSuggestions();
        return;
      }

      // Room picker toggle
      const pickCard = e.target.closest('[data-pick-room-id]');
      if (pickCard) {
        const rid = parseInt(pickCard.dataset.pickRoomId, 10);
        const room = (App.State.roomsCache || []).find((r) => r.id === rid);
        if (!room) return;
        if (State.bookingRoomsMap.has(rid)) {
          State.bookingRoomsMap.delete(rid);
        } else {
          const type = document.getElementById('corp-bk-type')?.value || 'عادي';
          State.bookingRoomsMap.set(rid, {
            room,
            customRate: type === 'حجز شهري' ? Number(room.monthly_price || 0) : Number(room.price_per_night || 0),
            guestName: '',
            guestIdNumber: '',
            guestNationality: getDefaultGroupNationality()
          });
        }
        renderBookingRoomPicker(App.State.roomsCache);
        renderSelectedRoomsTable();
        return;
      }

      // Remove selected room from table
      const remBtn = e.target.closest('.corp-remove-sel-room');
      if (remBtn) {
        const rid = parseInt(remBtn.dataset.roomId, 10);
        State.bookingRoomsMap.delete(rid);
        renderBookingRoomPicker(App.State.roomsCache);
        renderSelectedRoomsTable();
        return;
      }

      // Add room to existing active group inside folio modal
      if (e.target.closest('#corp-folio-btn-add-room')) {
        const sel = document.getElementById('corp-folio-add-room-select');
        const rid = parseInt(sel?.value || '0', 10);
        if (!rid || !State.currentGroupDetail) {
          toast('يرجى اختيار غرفة متاحة أولاً.', 'warning');
          return;
        }
        const addRes = await window.api.addRoomsToGroup({
          groupId: State.currentGroupDetail.group.id,
          rooms: [{ roomId: rid }]
        });
        if (!addRes?.success) {
          toast(addRes?.error || 'تعذر إلحاق الغرفة بالمجموعة.', 'error');
          return;
        }
        toast('تم إلحاق الغرفة بالمجموعة وتحديث الفاتورة الموحدة بنجاح.', 'success');
        refreshAllRelatedViews();
        await openGroupFolioModal(State.currentGroupDetail.group.id);
        return;
      }

      // Folio modal footer actions
      const folioActionBtn = e.target.closest('[data-folio-action]');
      if (folioActionBtn && State.currentGroupDetail) {
        const action = folioActionBtn.dataset.folioAction;
        const gid = State.currentGroupDetail.group.id;
        if (action === 'invoice') openGroupInvoiceModal(gid);
        else if (action === 'guest-statement' && App?.Helpers?.openGuestStatementModal && State.currentGroupDetail.primaryGuest?.id) {
          App.Helpers.openGuestStatementModal(State.currentGroupDetail.primaryGuest.id);
        }
        else if (action === 'payment') openGroupPaymentModal(gid);
        else if (action === 'extend') openGroupExtendModal(gid);
        else if (action === 'checkout') openGroupCheckoutModal(gid);
        else if (action === 'cancel') {
          const confirmFn = App?.Helpers?.showConfirmDialog || window.showConfirmDialog;
          if (typeof confirmFn !== 'function') {
            toast('تعذر فتح نافذة التأكيد، يرجى إعادة المحاولة.', 'error');
            return;
          }
          const ok = await confirmFn({
            title: 'تأكيد إلغاء الحجز متعدد الغرف',
            message: `هل أنت متأكد من إلغاء جميع الغرف النشطة في المجموعة ${State.currentGroupDetail.group.group_code} واسترداد المبالغ المدفوعة؟`,
            confirmText: 'نعم، إلغاء المجموعة',
            cancelText: 'تراجع',
            isDanger: true
          });
          if (!ok) return;
          const cancelRes = await window.api.cancelGroupReservation({ groupId: gid });
          if (!cancelRes?.success) {
            toast(cancelRes?.error || 'تعذر إلغاء المجموعة.', 'error');
            return;
          }
          toast(`تم إلغاء المجموعة واسترداد ${fmtMoney(cancelRes.refundedAmount)} ر.س بنجاح.`, 'success');
          hideModal('corp-folio-modal');
          refreshAllRelatedViews();
        }
      }
    });

    // Live guest lookup search (by name, phone, ID, or nationality)
    const guestSearchInput = document.getElementById('grp-bk-guest-search');
    guestSearchInput?.addEventListener('input', (e) => {
      clearTimeout(State.guestSearchTimer);
      const val = e.target.value;
      State.guestSearchTimer = setTimeout(() => runGuestSearchLookup(val), 180);
    });
    guestSearchInput?.addEventListener('focus', (e) => {
      const val = String(e.target.value || '').trim();
      if (val.length >= 2) runGuestSearchLookup(val);
    });
    guestSearchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const box = document.getElementById('grp-bk-guest-suggestions');
        const firstMatch = box?._items?.[0];
        if (firstMatch) {
          applySelectedPrimaryGuest(firstMatch, { triggeredBy: 'search' });
          guestSearchInput.value = '';
          hideGuestSuggestions();
        } else if (guestSearchInput.value.trim().length >= 2) {
          runGuestSearchLookup(guestSearchInput.value);
        }
      } else if (e.key === 'Escape') {
        hideGuestSuggestions();
      }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.grp-guest-search-wrap')) {
        hideGuestSuggestions();
      }
    });

    // Returning guest automatic lookup & auto-fill on National ID / Passport and Phone inputs
    const grpGuestPhoneEl = document.getElementById('grp-bk-guest-phone');
    const grpGuestIdEl = document.getElementById('grp-bk-guest-id');

    grpGuestPhoneEl?.addEventListener('input', () => {
      if (State.isProgrammaticGuestFill) return;
      clearTimeout(State.guestAutofillTimer);
      State.guestAutofillTimer = setTimeout(() => handleGroupGuestAutofill('phone'), 280);
    });
    grpGuestPhoneEl?.addEventListener('blur', () => {
      if (State.isProgrammaticGuestFill) return;
      handleGroupGuestAutofill('phone');
    });

    grpGuestIdEl?.addEventListener('input', () => {
      if (State.isProgrammaticGuestFill) return;
      clearTimeout(State.guestAutofillTimer);
      State.guestAutofillTimer = setTimeout(() => handleGroupGuestAutofill('id'), 280);
    });
    grpGuestIdEl?.addEventListener('blur', () => {
      if (State.isProgrammaticGuestFill) return;
      handleGroupGuestAutofill('id');
    });

    // Clear linked guest ID if staff manually edits name/phone/id away from the linked guest
    ['grp-bk-guest-name', 'grp-bk-guest-phone', 'grp-bk-guest-id'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', () => {
        if (State.isProgrammaticGuestFill) return;
        if (State.selectedPrimaryGuest) {
          const curName = document.getElementById('grp-bk-guest-name')?.value.trim() || '';
          const curPhone = document.getElementById('grp-bk-guest-phone')?.value.trim() || '';
          const curId = document.getElementById('grp-bk-guest-id')?.value.trim() || '';
          if (
            curName !== (State.selectedPrimaryGuest.name || '')
            || curPhone !== (State.selectedPrimaryGuest.phone || '')
            || curId !== (State.selectedPrimaryGuest.id_number || '')
          ) {
            State.selectedPrimaryGuest = null;
            State.lastAutoFilledGuestId = null;
            const badge = document.getElementById('grp-bk-linked-badge');
            if (badge) badge.style.display = 'none';
            const banBanner = document.getElementById('grp-bk-ban-banner');
            if (banBanner) banBanner.style.display = 'none';
          }
        }
      });
    });

    // Dynamic inputs inside booking modal
    document.getElementById('corp-bk-type')?.addEventListener('change', () => {
      syncBookingTypeVisibility();
      renderBookingRoomPicker(App.State.roomsCache);
    });
    ['corp-bk-checkin', 'corp-bk-checkout', 'corp-bk-months', 'corp-bk-discount', 'corp-bk-paid'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', () => renderSelectedRoomsTable());
      document.getElementById(id)?.addEventListener('change', () => renderSelectedRoomsTable());
    });
    document.getElementById('corp-bk-per-room-guests')?.addEventListener('change', () => renderSelectedRoomsTable());
    document.getElementById('corp-bk-room-search')?.addEventListener('input', () => renderBookingRoomPicker(App.State.roomsCache));
    document.getElementById('corp-bk-available-only')?.addEventListener('change', () => renderBookingRoomPicker(App.State.roomsCache));

    document.getElementById('grp-bk-guest-nationality')?.addEventListener('change', (e) => {
      const customEl = document.getElementById('grp-bk-guest-nationality-custom');
      if (customEl) {
        const isOther = e.target.value === 'أخرى';
        customEl.style.display = isOther ? 'block' : 'none';
        if (isOther) customEl.focus();
      }
    });

    document.getElementById('corp-bk-selected-tbody')?.addEventListener('input', (e) => {
      const rid = parseInt(e.target.dataset.roomId, 10);
      const entry = State.bookingRoomsMap.get(rid);
      if (!entry) return;
      if (e.target.classList.contains('corp-sel-rate')) {
        entry.customRate = Number(e.target.value || 0);
        const rowTotalEl = e.target.closest('tr')?.querySelector('.corp-sel-row-total');
        if (rowTotalEl) rowTotalEl.textContent = `${fmtMoney(computeSelectedRoomTotal(entry))} ر.س`;
        updateGroupBookingSummary();
      } else if (e.target.classList.contains('corp-sel-guest-name')) {
        entry.guestName = e.target.value;
      } else if (e.target.classList.contains('corp-sel-guest-id')) {
        entry.guestIdNumber = e.target.value;
      }
    });

    document.getElementById('corp-bk-selected-tbody')?.addEventListener('change', (e) => {
      const rid = parseInt(e.target.dataset.roomId, 10);
      const entry = State.bookingRoomsMap.get(rid);
      if (!entry) return;
      if (e.target.classList.contains('corp-sel-guest-nationality')) {
        entry.guestNationality = e.target.value || 'سعودي';
      }
    });

    // Per-room resident National ID / Passport auto-fill on blur
    document.getElementById('corp-bk-selected-tbody')?.addEventListener('focusout', async (e) => {
      if (!e.target.classList?.contains('corp-sel-guest-id')) return;
      const rid = parseInt(e.target.dataset.roomId, 10);
      const entry = State.bookingRoomsMap.get(rid);
      const idVal = String(e.target.value || '').trim();
      if (!entry || idVal.length < 4) return;
      try {
        const res = await window.api.searchGuest({ phone: '', id_number: idVal });
        if (res?.success && res.guest) {
          const tr = e.target.closest('tr');
          const nameInput = tr?.querySelector('.corp-sel-guest-name');
          const natSelect = tr?.querySelector('.corp-sel-guest-nationality');
          if (res.guest.name && nameInput && !nameInput.value.trim()) {
            nameInput.value = res.guest.name;
            entry.guestName = res.guest.name;
            highlightGroupField(nameInput);
          }
          if (res.guest.nationality && natSelect) {
            entry.guestNationality = res.guest.nationality;
            if (!GROUP_NATIONALITIES.includes(res.guest.nationality)) {
              const opt = document.createElement('option');
              opt.value = res.guest.nationality;
              opt.textContent = res.guest.nationality;
              natSelect.prepend(opt);
            }
            natSelect.value = res.guest.nationality;
            highlightGroupField(natSelect);
          }
        }
      } catch (_) {}
    });

    // Multi-Room Booking Form Submit
    document.getElementById('corp-booking-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const guestName = document.getElementById('grp-bk-guest-name').value.trim();
      if (!guestName) {
        toast('يرجى إدخال اسم العميل (صاحب الحجز) أولاً.', 'error');
        return;
      }
      if (State.bookingRoomsMap.size === 0) {
        toast('يرجى اختيار غرفة واحدة على الأقل.', 'error');
        return;
      }

      const bookingType = document.getElementById('corp-bk-type').value;
      const checkInDate = document.getElementById('corp-bk-checkin').value;
      const checkOutDate = document.getElementById('corp-bk-checkout').value;
      const monthsCount = parseInt(document.getElementById('corp-bk-months').value || '1', 10) || 1;
      const perRoom = Boolean(document.getElementById('corp-bk-per-room-guests').checked);
      const defaultNat = getDefaultGroupNationality();

      const primaryGuest = {
        id: State.selectedPrimaryGuest?.id || null,
        name: guestName,
        phone: document.getElementById('grp-bk-guest-phone').value.trim(),
        idNumber: document.getElementById('grp-bk-guest-id').value.trim(),
        nationality: defaultNat
      };

      const roomsPayload = Array.from(State.bookingRoomsMap.values()).map((entry) => ({
        roomId: entry.room.id,
        customNightlyPrice: bookingType !== 'حجز شهري' ? entry.customRate : undefined,
        monthlyPrice: bookingType === 'حجز شهري' ? entry.customRate : undefined,
        guestName: perRoom && entry.guestName ? entry.guestName.trim() : undefined,
        guestIdNumber: perRoom && entry.guestIdNumber ? entry.guestIdNumber.trim() : undefined,
        guestNationality: perRoom ? (entry.guestNationality || defaultNat) : defaultNat
      }));

      const submitBtn = document.getElementById('corp-booking-submit-btn');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await window.api.createGroupReservation({
          primaryGuest,
          bookingType,
          checkInDate,
          checkOutDate: bookingType === 'حجز شهري' ? null : checkOutDate,
          monthsCount,
          rooms: roomsPayload,
          groupDiscountAmount: Number(document.getElementById('corp-bk-discount').value || 0),
          groupDiscountReason: document.getElementById('corp-bk-discount-reason').value.trim(),
          paidAmount: Number(document.getElementById('corp-bk-paid').value || 0),
          depositAmount: Number(document.getElementById('corp-bk-deposit').value || 0),
          paymentMethod: document.getElementById('corp-bk-paymethod').value,
          notes: document.getElementById('corp-bk-notes').value.trim(),
          overrideBan: Boolean(document.getElementById('grp-bk-ban-override')?.checked)
        });

        if (!res?.success) {
          toast(res?.error || 'تعذر إنشاء الحجز متعدد الغرف.', 'error');
          return;
        }
        toast(`تم إنشاء الحجز متعدد الغرف ${res.groupCode} (${res.roomsCount} غرف) بنجاح!`, 'success');
        hideModal('corp-booking-modal');
        refreshAllRelatedViews();
        await openGroupInvoiceModal(res.groupId);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Group Payment Form Submit
    document.getElementById('corp-payment-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!State.currentGroupDetail) return;
      const gid = State.currentGroupDetail.group.id;
      const res = await window.api.addGroupPayment({
        groupId: gid,
        amount: Number(document.getElementById('corp-pay-amount').value || 0),
        paymentMethod: document.getElementById('corp-pay-method').value,
        notes: document.getElementById('corp-pay-notes').value.trim()
      });
      if (!res?.success) {
        toast(res?.error || 'تعذر تسجيل الدفعة.', 'error');
        return;
      }
      toast(`تم تسجيل السند الموحد ${res.masterReceiptNumber} بمبلغ ${fmtMoney(res.amount)} ر.س بنجاح.`, 'success');
      hideModal('corp-payment-modal');
      refreshAllRelatedViews();
      if (document.getElementById('corp-folio-modal')?.style.display === 'flex') {
        await openGroupFolioModal(gid);
      }
    });

    // Group Checkout Preview Updates & Submit
    ['corp-co-latefee', 'corp-co-discount', 'corp-co-deposit-action', 'corp-co-custom-total', 'corp-co-deferred'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', () => refreshCheckoutModalPreview(false));
      document.getElementById(id)?.addEventListener('change', () => refreshCheckoutModalPreview(false));
    });
    document.querySelectorAll('input[name="corp-co-mode"]').forEach((radio) => {
      radio.addEventListener('change', () => refreshCheckoutModalPreview(false));
    });

    document.getElementById('corp-checkout-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!State.currentGroupDetail) return;
      const gid = State.currentGroupDetail.group.id;
      const settlementMode = getSelectedCheckoutMode();
      const customTotalRaw = document.getElementById('corp-co-custom-total')?.value;
      const settlementReason = settlementMode === 'custom'
        ? (document.getElementById('corp-co-custom-reason')?.value.trim() || '')
        : (document.getElementById('corp-co-policy-reason')?.value.trim() || '');
      const res = await window.api.checkoutGroupReservation(gid, {
        lateCheckoutFee: Number(document.getElementById('corp-co-latefee').value || 0),
        discountAmount: settlementMode === 'custom' ? 0 : Number(document.getElementById('corp-co-discount').value || 0),
        discountReason: settlementMode === 'custom' ? '' : document.getElementById('corp-co-discount-reason').value.trim(),
        depositAction: document.getElementById('corp-co-deposit-action').value,
        settlementMode,
        customTotalAmount: settlementMode === 'custom' && customTotalRaw !== '' ? Number(customTotalRaw) : null,
        settlementReason,
        checkoutPolicy: settlementMode,
        checkoutPolicyReason: settlementReason,
        paymentMethod: document.getElementById('corp-co-paymethod').value,
        paidNow: Number(document.getElementById('corp-co-paidnow').value || 0),
        allowDeferredBalance: Boolean(document.getElementById('corp-co-deferred').checked)
      });
      if (!res?.success) {
        toast(res?.error || 'تعذر إتمام مغادرة المجموعة.', 'error');
        return;
      }
      const refundNote = res.refundedAmount > 0 ? ` (تم استرداد ${fmtMoney(res.refundedAmount)} ر.س)` : '';
      toast(`تمت مغادرة ${res.checkedOutRoomsCount} غرف للمجموعة ${res.groupCode}${refundNote} بنجاح.`, 'success');
      hideModal('corp-checkout-modal');
      hideModal('corp-folio-modal');
      refreshAllRelatedViews();
      await openGroupInvoiceModal(gid);
    });

    // Group Extend Mode, Live Preview & Submit
    document.getElementById('corp-ext-mode')?.addEventListener('change', () => syncExtendModalFields());
    document.getElementById('corp-ext-months')?.addEventListener('input', () => refreshExtendModalPreview());
    document.getElementById('corp-ext-months')?.addEventListener('change', () => refreshExtendModalPreview());
    document.getElementById('corp-ext-newdate')?.addEventListener('change', () => refreshExtendModalPreview());

    document.getElementById('corp-extend-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!State.currentGroupDetail) return;
      const gid = State.currentGroupDetail.group.id;
      const isMonthly = State.currentGroupDetail.group.booking_type === 'حجز شهري';
      const mode = document.getElementById('corp-ext-mode')?.value || 'months';
      const payload = {
        groupId: gid,
        additionalPaidAmount: Number(document.getElementById('corp-ext-paid').value || 0),
        paymentMethod: document.getElementById('corp-ext-method').value
      };
      if (isMonthly && mode === 'months') {
        payload.extendMonths = Math.max(1, parseInt(document.getElementById('corp-ext-months').value || '1', 10) || 1);
      } else {
        payload.newCheckOutDate = document.getElementById('corp-ext-newdate').value;
      }
      const res = await window.api.extendGroupReservation(payload);
      if (!res?.success) {
        toast(res?.error || 'تعذر تمديد المجموعة.', 'error');
        return;
      }
      toast(`تم تمديد ${res.extendedRoomsCount} غرف حتى ${res.newCheckOutDate} (${res.cycleTitle || 'تمديد'}) بنجاح.`, 'success');
      hideModal('corp-extend-modal');
      refreshAllRelatedViews();
      await openGroupFolioModal(gid);
    });

    // Consolidated Invoice Toolbar: Daily/Monthly Selector, Cycle Tabs, Print, Preview, PDF, WhatsApp
    document.getElementById('corp-inv-brand-profile')?.addEventListener('change', (e) => {
      State.invoiceHeaderProfile = e.target.value === 'monthly' ? 'monthly' : 'daily';
      renderConsolidatedInvoiceHtml();
    });

    document.getElementById('corp-inv-tabs-container')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-corp-cycle-index]');
      if (!btn) return;
      State.invoiceCycleIndex = Number(btn.dataset.corpCycleIndex);
      renderConsolidatedInvoiceHtml();
    });

    document.getElementById('corp-inv-btn-print')?.addEventListener('click', () => {
      const html = document.getElementById('corp-invoice-printable')?.innerHTML || '';
      if (!html.trim()) return;
      if (App?.Helpers?.printIsolatedElement) {
        App.Helpers.printIsolatedElement(html, State.currentInvoiceData?.invoiceNumber || 'سند حجز متعدد الغرف', true);
      } else {
        window.api.openPrintPreviewWindow({
          html,
          title: State.currentInvoiceData?.invoiceNumber || 'سند حجز متعدد الغرف'
        });
      }
    });

    document.getElementById('corp-inv-btn-preview')?.addEventListener('click', async () => {
      const html = document.getElementById('corp-invoice-printable')?.innerHTML || '';
      if (!html.trim()) return;
      await window.api.openPrintPreviewWindow({
        html,
        title: `معاينة ${State.currentInvoiceData?.invoiceNumber || 'الفاتورة الموحدة'}`
      });
    });

    document.getElementById('corp-inv-btn-pdf')?.addEventListener('click', async () => {
      const html = document.getElementById('corp-invoice-printable')?.innerHTML || '';
      if (!html.trim()) return;
      const invNo = State.currentInvoiceData?.invoiceNumber || 'group_invoice';
      toast('جاري تصدير الفاتورة الموحدة بصيغة PDF...', 'info');
      const res = await window.api.printToPdf({
        html,
        title: `الفاتورة الموحدة ${invNo}`,
        defaultFilename: `${invNo}.pdf`
      });
      if (res && !res.canceled && res.success) {
        toast(`تم حفظ الفاتورة الموحدة بنجاح في: ${res.filePath}`, 'success');
      } else if (res && !res.canceled) {
        toast(res?.error || 'فشل تصدير ملف PDF.', 'error');
      }
    });

    document.getElementById('corp-inv-btn-whatsapp')?.addEventListener('click', async () => {
      const data = State.currentInvoiceData;
      if (!data) return;
      const phone = String(data.primaryGuest?.phone || '').replace(/[^\d]/g, '');
      const cleanPhone = phone.startsWith('05') ? `966${phone.slice(1)}` : phone;
      const msg = [
        'السلام عليكم ورحمة الله وبركاته',
        `ملخص الفاتورة الموحدة رقم: ${data.invoiceNumber}`,
        `العميل: ${data.primaryGuest?.name || ''}`,
        `رقم المجموعة: ${data.group.group_code}`,
        `عدد الغرف: ${data.rooms.length} غرف (${data.rooms.map((r) => r.room_number).join('، ')})`,
        `الفترة: من ${data.group.check_in_date} إلى ${data.group.check_out_date || 'مفتوح'}`,
        `الإجمالي: ${fmtMoney(data.financials.grandTotal)} ر.س`,
        `المدفوع: ${fmtMoney(data.financials.totalPaid)} ر.س`,
        `المتبقي: ${fmtMoney(data.financials.remainingBalance)} ر.س`
      ].join('\n');
      const url = cleanPhone
        ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(msg)}`
        : `https://wa.me/?text=${encodeURIComponent(msg)}`;
      await window.api.openWhatsApp(url);
    });
  }

  function initMultiRoomBindings() {
    document.getElementById('btn-res-multiroom-booking')?.addEventListener('click', () => openMultiRoomBookingModal());

    // Global click delegation for multi-room badges on Reservations table & Room cards
    document.addEventListener('click', (e) => {
      const badge = e.target.closest('[data-open-group-folio-id], [data-open-corp-group-id]');
      if (badge) {
        e.stopPropagation();
        const dd = document.getElementById('res-overflow-dropdown');
        if (dd) dd.style.display = 'none';
        const gid = parseInt(badge.dataset.openGroupFolioId || badge.dataset.openCorpGroupId, 10);
        if (gid) openGroupFolioModal(gid);
        return;
      }
      const invBadge = e.target.closest('[data-open-group-invoice-id], [data-open-corp-invoice-id]');
      if (invBadge) {
        e.stopPropagation();
        const dd = document.getElementById('res-overflow-dropdown');
        if (dd) dd.style.display = 'none';
        const gid = parseInt(invBadge.dataset.openGroupInvoiceId || invBadge.dataset.openCorpInvoiceId, 10);
        if (gid) openGroupInvoiceModal(gid);
      }
    });
  }

  // Expose helpers on DashboardApp namespace
  App.Helpers.openMultiRoomBookingModal = openMultiRoomBookingModal;
  App.Helpers.openGroupFolioModal = openGroupFolioModal;
  App.Helpers.openGroupInvoiceModal = openGroupInvoiceModal;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMultiRoomBindings);
  } else {
    initMultiRoomBindings();
  }
})(window.DashboardApp);
