/**
 * نظام ريحانة للوحدات السكنية (Rayhana Suites ERP)
 * Unified Customer Statement of Account Modal (Single-Room & Multi-Room Groups)
 * Features: Date-Range Filter, Quick Presets, Opening & Running Balances,
 * Bookings Summary, Daily/Monthly Letterheads (no seal on Daily), A4 Print,
 * Print Preview, PDF Export, 3-Sheet Excel Export, WhatsApp Share.
 */

(function (App) {
  'use strict';

  const StmtState = {
    mounted: false,
    guestId: null,
    startDate: '',
    endDate: '',
    activePreset: 'all',
    includeCancelled: false,
    includeOtherGroupStays: false,
    headerProfile: 'daily', // 'daily' (no seal) | 'monthly' (with seal)
    data: null
  };

  function stmtEsc(val) {
    if (App?.Helpers?.escapeHtml) return App.Helpers.escapeHtml(val);
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function stmtToast(msg, type = 'info') {
    if (typeof window.showToast === 'function') window.showToast(msg, type);
    else if (App?.Helpers?.showToast) App.Helpers.showToast(msg, type);
  }

  function stmtRound(v) {
    if (App?.Helpers?.roundMoney) return App.Helpers.roundMoney(v);
    const n = Number(v || 0);
    return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
  }

  function stmtMoney(v) {
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(stmtRound(v));
  }

  function stmtGetBizToday() {
    if (App?.State?.businessDate) return String(App.State.businessDate).slice(0, 10);
    if (App?.Helpers?.getLocalDateString) return App.Helpers.getLocalDateString();
    return new Date().toISOString().slice(0, 10);
  }

  function stmtComputePresetDates(preset) {
    const today = stmtGetBizToday();
    const parts = today.split('-').map(Number);
    const y = parts[0] || new Date().getFullYear();
    const m = parts[1] || (new Date().getMonth() + 1);

    const pad = (n) => String(n).padStart(2, '0');
    const lastDayOfMonth = (yr, mo) => new Date(yr, mo, 0).getDate();

    if (preset === 'this_month') {
      return {
        startDate: `${y}-${pad(m)}-01`,
        endDate: `${y}-${pad(m)}-${pad(lastDayOfMonth(y, m))}`
      };
    }
    if (preset === 'last_month') {
      const prevY = m === 1 ? y - 1 : y;
      const prevM = m === 1 ? 12 : m - 1;
      return {
        startDate: `${prevY}-${pad(prevM)}-01`,
        endDate: `${prevY}-${pad(prevM)}-${pad(lastDayOfMonth(prevY, prevM))}`
      };
    }
    if (preset === 'last_3_months') {
      const d = new Date(y, m - 1 - 2, 1);
      return {
        startDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`,
        endDate: today
      };
    }
    if (preset === 'this_year') {
      return {
        startDate: `${y}-01-01`,
        endDate: `${y}-12-31`
      };
    }
    return { startDate: '', endDate: '' };
  }

  function stmtResolveLetterhead(brand, profileKey) {
    const b = brand || {};
    if (profileKey === 'monthly') {
      return {
        placeName: b.monthlyCompanyAr || b.companyAr || b.nameAr || 'ريحانة للوحدات السكنية',
        address: b.monthlyAddress || b.address || '',
        postalCode: b.monthlyPostalCode || b.postalCode || '',
        phone: b.monthlyPhone || b.phone || '',
        crNumber: b.monthlyCrNumber || b.crNumber || ''
      };
    }
    return {
      placeName: b.nameAr || 'ريحانة للوحدات السكنية',
      address: b.address || '',
      postalCode: b.postalCode || '',
      phone: b.phone || '',
      crNumber: b.crNumber || ''
    };
  }

  function ensureStatementModalMounted() {
    if (StmtState.mounted && document.getElementById('account-statement-modal')) return;
    StmtState.mounted = true;

    const modal = document.createElement('div');
    modal.id = 'account-statement-modal';
    modal.className = 'corp-modal-backdrop';
    modal.setAttribute('dir', 'rtl');
    modal.innerHTML = `
      <div class="corp-modal-card" style="max-width: 1080px;">
        <div class="corp-modal-header">
          <div>
            <h3 id="stmt-modal-title" style="margin:0; font-size:1.08rem; font-weight:800; color:#0f172a;">📄 كشف حساب تفصيلي</h3>
            <p id="stmt-modal-subtitle" style="margin:2px 0 0; font-size:0.78rem; color:#64748b;"></p>
          </div>
          <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
            <select id="stmt-brand-profile" title="اختيار ترويسة كشف الحساب (يومي أو شهري)" style="padding:5px 10px; border:1px solid #cbd5e1; border-radius:8px; font-size:0.78rem; font-weight:700; color:#1e293b; background:#ffffff;">
              <option value="daily">اسم الفندق (يومي)</option>
              <option value="monthly">اسم المؤسسة (شهري)</option>
            </select>
            <button type="button" id="stmt-btn-print" class="btn btn-sm btn-secondary">🖨️ طباعة</button>
            <button type="button" id="stmt-btn-preview" class="btn btn-sm btn-secondary">معاينة</button>
            <button type="button" id="stmt-btn-pdf" class="btn btn-sm btn-primary">تصدير PDF</button>
            <button type="button" id="stmt-btn-excel" class="btn btn-sm btn-secondary" style="color:#065f46; border-color:#a7f3d0; background:#ecfdf5; font-weight:700;">📊 Excel</button>
            <button type="button" id="stmt-btn-whatsapp" class="btn btn-sm btn-secondary" style="color:#047857; border-color:#a7f3d0; background:#f0fdf4; font-weight:700;">واتساب</button>
            <button type="button" id="stmt-btn-close" class="btn btn-sm btn-secondary" title="إغلاق">✕</button>
          </div>
        </div>

        <!-- Filter & Quick Presets Bar -->
        <div class="stmt-filter-bar">
          <div class="stmt-presets-row">
            <button type="button" class="stmt-preset-btn active" data-stmt-preset="all">الكل (من أول حجز)</button>
            <button type="button" class="stmt-preset-btn" data-stmt-preset="this_month">هذا الشهر</button>
            <button type="button" class="stmt-preset-btn" data-stmt-preset="last_month">الشهر الماضي</button>
            <button type="button" class="stmt-preset-btn" data-stmt-preset="last_3_months">آخر 3 أشهر</button>
            <button type="button" class="stmt-preset-btn" data-stmt-preset="this_year">السنة الحالية</button>
          </div>
          <div class="stmt-date-controls">
            <label class="stmt-date-field">
              <span>من تاريخ</span>
              <input type="date" id="stmt-start-date">
            </label>
            <label class="stmt-date-field">
              <span>إلى تاريخ</span>
              <input type="date" id="stmt-end-date">
            </label>
            <button type="button" id="stmt-btn-apply-filter" class="btn btn-sm btn-primary">تطبيق الفلتر</button>
            <button type="button" id="stmt-btn-reset-filter" class="btn btn-sm btn-secondary">إعادة ضبط</button>
          </div>
          <div class="stmt-toggles-row">
            <label class="stmt-toggle-label">
              <input type="checkbox" id="stmt-toggle-cancelled">
              <span>إظهار الحجوزات الملغاة <small id="stmt-cancelled-badge" style="color:#64748b;"></small></span>
            </label>
            <label class="stmt-toggle-label" id="stmt-other-groups-toggle-wrap" style="display:none;">
              <input type="checkbox" id="stmt-toggle-other-groups">
              <span>إظهار الإقامات المسجلة ضمن مجموعات عملاء آخرين <small id="stmt-other-groups-badge" style="color:#1e40af;"></small></span>
            </label>
          </div>
        </div>

        <div id="stmt-printable-container" class="corp-modal-body" style="background:#f1f5f9;"></div>
      </div>
    `;
    document.body.appendChild(modal);

    const closeModal = () => {
      modal.style.display = 'none';
    };

    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('#stmt-btn-close')) {
        closeModal();
        return;
      }

      const presetBtn = e.target.closest('[data-stmt-preset]');
      if (presetBtn) {
        const preset = presetBtn.dataset.stmtPreset;
        StmtState.activePreset = preset;
        const dates = stmtComputePresetDates(preset);
        StmtState.startDate = dates.startDate;
        StmtState.endDate = dates.endDate;
        const startEl = document.getElementById('stmt-start-date');
        const endEl = document.getElementById('stmt-end-date');
        if (startEl) startEl.value = dates.startDate;
        if (endEl) endEl.value = dates.endDate;
        syncPresetButtonsUI();
        fetchAndRenderStatement();
        return;
      }

      const openGrpBtn = e.target.closest('[data-stmt-open-group]');
      if (openGrpBtn) {
        const gid = parseInt(openGrpBtn.dataset.stmtOpenGroup, 10);
        if (gid && App?.Helpers?.openGroupInvoiceModal) {
          App.Helpers.openGroupInvoiceModal(gid);
        }
        return;
      }

      const openResBtn = e.target.closest('[data-stmt-open-res]');
      if (openResBtn) {
        const rid = parseInt(openResBtn.dataset.stmtOpenRes, 10);
        if (rid && typeof window.openInvoiceModal === 'function') {
          window.openInvoiceModal(rid);
        }
      }
    });

    document.getElementById('stmt-btn-apply-filter')?.addEventListener('click', () => {
      StmtState.startDate = document.getElementById('stmt-start-date')?.value || '';
      StmtState.endDate = document.getElementById('stmt-end-date')?.value || '';
      StmtState.activePreset = (!StmtState.startDate && !StmtState.endDate) ? 'all' : 'custom';
      syncPresetButtonsUI();
      fetchAndRenderStatement();
    });

    document.getElementById('stmt-btn-reset-filter')?.addEventListener('click', () => {
      StmtState.startDate = '';
      StmtState.endDate = '';
      StmtState.activePreset = 'all';
      StmtState.includeCancelled = false;
      StmtState.includeOtherGroupStays = false;
      const startEl = document.getElementById('stmt-start-date');
      const endEl = document.getElementById('stmt-end-date');
      const cancelEl = document.getElementById('stmt-toggle-cancelled');
      const otherEl = document.getElementById('stmt-toggle-other-groups');
      if (startEl) startEl.value = '';
      if (endEl) endEl.value = '';
      if (cancelEl) cancelEl.checked = false;
      if (otherEl) otherEl.checked = false;
      syncPresetButtonsUI();
      fetchAndRenderStatement();
    });

    document.getElementById('stmt-toggle-cancelled')?.addEventListener('change', (e) => {
      StmtState.includeCancelled = Boolean(e.target.checked);
      fetchAndRenderStatement();
    });

    document.getElementById('stmt-toggle-other-groups')?.addEventListener('change', (e) => {
      StmtState.includeOtherGroupStays = Boolean(e.target.checked);
      fetchAndRenderStatement();
    });

    document.getElementById('stmt-brand-profile')?.addEventListener('change', (e) => {
      StmtState.headerProfile = e.target.value === 'monthly' ? 'monthly' : 'daily';
      renderStatementDocument();
    });

    document.getElementById('stmt-btn-print')?.addEventListener('click', () => {
      const html = document.getElementById('stmt-printable-container')?.innerHTML || '';
      if (!html.trim()) return;
      const docTitle = buildStatementTitle();
      if (App?.Helpers?.printIsolatedElement) {
        App.Helpers.printIsolatedElement(html, docTitle, true);
      } else {
        window.api.openPrintPreviewWindow({ html, title: docTitle });
      }
    });

    document.getElementById('stmt-btn-preview')?.addEventListener('click', async () => {
      const html = document.getElementById('stmt-printable-container')?.innerHTML || '';
      if (!html.trim()) return;
      await window.api.openPrintPreviewWindow({
        html,
        title: `معاينة ${buildStatementTitle()}`
      });
    });

    document.getElementById('stmt-btn-pdf')?.addEventListener('click', async () => {
      const html = document.getElementById('stmt-printable-container')?.innerHTML || '';
      if (!html.trim()) return;
      const docTitle = buildStatementTitle();
      const safeFile = buildStatementFileBase();
      stmtToast('جاري تصدير كشف الحساب بصيغة PDF...', 'info');
      const res = await window.api.printToPdf({
        html,
        title: docTitle,
        defaultFilename: `${safeFile}.pdf`
      });
      if (res && !res.canceled && res.success) {
        stmtToast(`تم حفظ كشف الحساب PDF بنجاح في: ${res.filePath}`, 'success');
      } else if (res && !res.canceled) {
        stmtToast(res?.error || 'فشل تصدير ملف PDF.', 'error');
      }
    });

    document.getElementById('stmt-btn-excel')?.addEventListener('click', () => {
      exportStatementToExcel();
    });

    document.getElementById('stmt-btn-whatsapp')?.addEventListener('click', async () => {
      await shareStatementOnWhatsApp();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal.style.display === 'flex') {
        closeModal();
      }
    });
  }

  function syncPresetButtonsUI() {
    document.querySelectorAll('.stmt-preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.stmtPreset === StmtState.activePreset);
    });
  }

  function buildStatementTitle() {
    const d = StmtState.data;
    if (!d) return 'كشف حساب';
    return `كشف حساب عميل - ${d.entity?.name || ''}`;
  }

  function buildStatementFileBase() {
    const d = StmtState.data;
    const idPart = d?.entity?.id || '0';
    const fromPart = d?.period?.isAllTime ? 'all' : `${d?.period?.startDate || 'start'}_to_${d?.period?.endDate || 'end'}`;
    return `guest_statement_${idPart}_${fromPart}`;
  }

  async function fetchAndRenderStatement() {
    const container = document.getElementById('stmt-printable-container');
    if (container) {
      container.innerHTML = '<div style="padding:36px; text-align:center; color:#475569; font-weight:700;">جاري إعداد كشف الحساب ومطابقة الأرصدة...</div>';
    }

    try {
      const res = await window.api.getGuestAccountStatement({
        guestId: StmtState.guestId,
        startDate: StmtState.startDate || null,
        endDate: StmtState.endDate || null,
        includeCancelled: StmtState.includeCancelled,
        includeOtherGroupStays: StmtState.includeOtherGroupStays
      });

      if (!res?.success || !res.data) {
        throw new Error(res?.error || 'تعذر تحميل كشف الحساب.');
      }

      StmtState.data = res.data;
      renderStatementDocument();
    } catch (err) {
      if (container) {
        container.innerHTML = `<div style="padding:28px; text-align:center; color:#dc2626; font-weight:700; background:#fef2f2; border:1px solid #fecaca; border-radius:10px;">⚠️ ${stmtEsc(err.message)}</div>`;
      }
      stmtToast(err.message, 'error');
    }
  }

  function renderStatementDocument() {
    const data = StmtState.data;
    const container = document.getElementById('stmt-printable-container');
    if (!data || !container) return;

    const { entity, period, summary, bookingsSummary, ledgerEntries, meta } = data;
    const brand = App?.Helpers?.getActiveBrand ? App.Helpers.getActiveBrand() : (App?.State?.branding || {});
    const activeProfile = StmtState.headerProfile === 'monthly' ? 'monthly' : 'daily';
    const letterhead = stmtResolveLetterhead(brand, activeProfile);
    const showMonthlySeal = activeProfile === 'monthly';

    const titleEl = document.getElementById('stmt-modal-title');
    const subEl = document.getElementById('stmt-modal-subtitle');
    if (titleEl) {
      titleEl.textContent = `📄 كشف حساب العميل — ${entity.name}`;
    }

    const periodDisplay = period.isAllTime
      ? (data.allTimeRange?.firstDate
        ? `كامل الفترة (من ${data.allTimeRange.firstDate} إلى ${data.allTimeRange.lastDate})`
        : 'كامل الفترة (من أول حجز لآخر حجز)')
      : `من ${period.startDate || 'البداية'} إلى ${period.endDate || 'اليوم'}`;

    if (subEl) {
      subEl.textContent = `${periodDisplay} • ${summary.bookingsCount} حجز (${summary.roomsCount} غرفة) • ${summary.paymentsCount} سند قبض`;
    }

    const cancelBadge = document.getElementById('stmt-cancelled-badge');
    if (cancelBadge) {
      cancelBadge.textContent = meta?.cancelledCount > 0 ? `(${meta.cancelledCount})` : '';
    }

    const otherWrap = document.getElementById('stmt-other-groups-toggle-wrap');
    const otherBadge = document.getElementById('stmt-other-groups-badge');
    if (otherWrap) {
      otherWrap.style.display = meta?.otherGroupStaysCount > 0 ? 'inline-flex' : 'none';
    }
    if (otherBadge && meta?.otherGroupStaysCount > 0) {
      otherBadge.textContent = `(${meta.otherGroupStaysCount} إقامة)`;
    }

    const now = new Date();
    const printDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const printTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

    const closing = stmtRound(summary.closingBalance);
    const closingColor = closing > 0.005 ? '#dc2626' : (closing < -0.005 ? '#1d4ed8' : '#047857');
    const closingStatusLabel = closing > 0.005
      ? 'رصيد مستحق على الحساب'
      : (closing < -0.005 ? 'رصيد دائن لصالح العميل' : 'الحساب مسدد بالكامل');

    const bookingsTotalPrice = stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.totalPrice || 0), 0));
    const bookingsTotalPaid = stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.paidAmount || 0), 0));
    const bookingsTotalRem = stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.remainingBalance || 0), 0));

    const stmtStyles = `
      <style>
        .stmt-document{box-sizing:border-box;width:100%;max-width:100%;padding:20px;border:1px solid #dbe3ec;border-radius:12px;background:#fff;color:#0f172a;display:flex;flex-direction:column;gap:14px;font:12.5px/1.48 "Segoe UI",Tahoma,"Cairo",Arial,sans-serif;direction:rtl;text-align:right}
        .stmt-document *{box-sizing:border-box}
        .stmt-doc-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding-bottom:12px;border-bottom:2px solid #e2e8f0}
        .stmt-doc-header h2{margin:0 0 4px;font-size:18px;font-weight:800;color:#1e293b}
        .stmt-doc-badge-card{background:#eff6ff;border:1px solid #dbeafe;border-radius:10px;padding:10px 14px;min-width:240px;font-size:12px;color:#334155;line-height:1.65}
        .stmt-doc-badge-pill{display:inline-block;background:#1e3a8a;color:#fff;padding:3px 10px;border-radius:6px;font-size:12px;font-weight:800;margin-bottom:6px}
        .stmt-info-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;padding-bottom:12px;border-bottom:1.5px solid #e2e8f0}
        .stmt-info-box{background:#f8fafc;border:1px solid #e2e8f0;border-radius:9px;padding:10px 12px;font-size:12px;line-height:1.65}
        .stmt-info-box h4{margin:0 0 5px;padding-bottom:4px;border-bottom:1px solid #e2e8f0;font-size:12.5px;font-weight:800;color:#1e293b}
        .stmt-kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
        .stmt-kpi-card{border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;background:#f8fafc}
        .stmt-kpi-label{font-size:11px;font-weight:700;color:#64748b}
        .stmt-kpi-value{font-size:15px;font-weight:900;color:#0f172a;margin-top:3px;direction:ltr;text-align:right;unicode-bidi:isolate}
        .stmt-kpi-sub{font-size:10.5px;color:#64748b;margin-top:2px}
        .stmt-section-title{margin:4px 0 6px;font-size:13.5px;font-weight:800;color:#1e1b4b;display:flex;align-items:center;justify-content:space-between;gap:8px}
        .stmt-table{width:100%;border-collapse:collapse;font-size:11.8px}
        .stmt-table th{background:#1e1b4b;color:#fff;padding:8px 8px;text-align:right;font-weight:700;white-space:nowrap}
        .stmt-table td{padding:7px 8px;border-bottom:1px solid #e2e8f0;vertical-align:middle}
        .stmt-table tbody tr:nth-child(even) td{background:#fafcff}
        .stmt-table tfoot td{background:#f1f5f9;font-weight:800;border-top:2px solid #cbd5e1;padding:9px 8px}
        .stmt-row-opening td{background:#eff6ff !important;font-weight:800;color:#1e3a8a}
        .stmt-row-refund td{background:#fff7f7 !important}
        .stmt-num{font-family:ui-monospace,Consolas,monospace;direction:ltr;unicode-bidi:isolate;white-space:nowrap}
        .stmt-pill{display:inline-block;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;white-space:nowrap}
        .stmt-pill-charge{background:#eef2ff;color:#3730a3}
        .stmt-pill-payment{background:#ecfdf5;color:#047857}
        .stmt-pill-refund{background:#fef2f2;color:#b91c1c}
        .stmt-pill-opening{background:#dbeafe;color:#1e40af}
        .stmt-link-btn{background:none;border:none;padding:0;color:#1d4ed8;font-weight:800;cursor:pointer;text-decoration:underline;font-family:inherit;font-size:inherit}
        .stmt-signatures{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;text-align:center;margin-top:8px;padding-top:12px;border-top:1px solid #e2e8f0;break-inside:avoid;page-break-inside:avoid}
        .stmt-signatures-monthly{grid-template-columns:repeat(3,minmax(0,1fr))}
        .stmt-sig-line{height:40px;border-bottom:1px dashed #94a3b8;width:75%;margin:6px auto 0;display:flex;align-items:center;justify-content:center}
        .stmt-seal-img{width:130px;height:78px;object-fit:contain;margin:4px auto 0;display:block}
        @page{size:A4;margin:10mm}
        @media print{
          html,body{margin:0!important;padding:0!important;background:#fff!important}
          *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}
          .stmt-document{border:0;border-radius:0;padding:0;gap:10px;font-size:9.8pt}
          .stmt-link-btn{color:#0f172a;text-decoration:none}
          .stmt-no-print{display:none!important}
        }
      </style>
    `;

    const bookingsTableHtml = bookingsSummary.length === 0
      ? '<div style="padding:14px; text-align:center; background:#f8fafc; border:1px dashed #cbd5e1; border-radius:8px; color:#64748b;">لا توجد حجوزات مطابقة للفترة المختارة.</div>'
      : `
        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:9px;">
          <table class="stmt-table">
            <thead>
              <tr>
                <th>المرجع / الرقم</th>
                <th>الغرف المشمولة</th>
                <th>نوع الحجز</th>
                <th>فترة الإقامة</th>
                <th style="text-align:center;">إجمالي الحجز</th>
                <th style="text-align:center;">المدفوع</th>
                <th style="text-align:center;">المتبقي</th>
                <th style="text-align:center;">الحالة</th>
              </tr>
            </thead>
            <tbody>
              ${bookingsSummary.map((b) => {
                const refHtml = b.isMultiRoomGroup
                  ? `<button type="button" class="stmt-link-btn stmt-num" data-stmt-open-group="${b.sourceGroupId}" title="فتح الفاتورة الموحدة">${stmtEsc(b.ref)}</button>`
                  : `<button type="button" class="stmt-link-btn stmt-num" data-stmt-open-res="${b.sourceReservationId}" title="فتح السند">${stmtEsc(b.ref)}</button>`;
                const roomCell = b.isMultiRoomGroup
                  ? `<strong>🛏️ ${b.roomsCount} غرف</strong> <span style="color:#64748b;">(${stmtEsc(b.roomNumbers)})</span>`
                  : `<strong>غرفة ${stmtEsc(b.roomNumbers)}</strong>${b.roomType ? ` <span style="color:#64748b;">(${stmtEsc(b.roomType)})</span>` : ''}${b.isOtherGroupStay && b.groupOwnerName ? `<div style="font-size:10px; color:#1e40af;">ضمن مجموعة: ${stmtEsc(b.groupOwnerName)}</div>` : ''}`;
                return `
                  <tr>
                    <td>${refHtml}</td>
                    <td>${roomCell}</td>
                    <td>${stmtEsc(b.bookingType)}</td>
                    <td class="stmt-num" style="text-align:right;">${stmtEsc(b.checkInDate)} ← ${stmtEsc(b.checkOutDate)}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:700;">${stmtMoney(b.totalPrice)}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:700; color:#047857;">${stmtMoney(b.paidAmount)}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:800; color:${b.remainingBalance > 0.005 ? '#dc2626' : '#047857'};">${stmtMoney(b.remainingBalance)}</td>
                    <td style="text-align:center;">${stmtEsc(b.status)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr>
                <td colspan="4">إجمالي الحجوزات المعروضة (${bookingsSummary.length} حجز — ${summary.roomsCount} غرفة)</td>
                <td class="stmt-num" style="text-align:center;">${stmtMoney(bookingsTotalPrice)}</td>
                <td class="stmt-num" style="text-align:center; color:#047857;">${stmtMoney(bookingsTotalPaid)}</td>
                <td class="stmt-num" style="text-align:center; color:${bookingsTotalRem > 0.005 ? '#dc2626' : '#047857'};">${stmtMoney(bookingsTotalRem)}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      `;

    const ledgerTableHtml = ledgerEntries.length === 0
      ? '<div style="padding:16px; text-align:center; background:#f8fafc; border:1px dashed #cbd5e1; border-radius:8px; color:#64748b;">لا توجد حركات مالية مسجلة خلال هذه الفترة.</div>'
      : `
        <div style="overflow-x:auto; border:1px solid #e2e8f0; border-radius:9px;">
          <table class="stmt-table">
            <thead>
              <tr>
                <th>التاريخ</th>
                <th>المرجع / السند</th>
                <th style="text-align:center;">نوع الحركة</th>
                <th>البيان</th>
                <th style="text-align:center;">الوسيلة</th>
                <th style="text-align:center;">مدين (عليه)</th>
                <th style="text-align:center;">دائن (له)</th>
                <th style="text-align:center;">الرصيد التراكمي</th>
              </tr>
            </thead>
            <tbody>
              ${ledgerEntries.map((row) => {
                const rowClass = row.isOpeningRow
                  ? 'stmt-row-opening'
                  : (row.entryType === 'refund' ? 'stmt-row-refund' : '');
                const pillClass = row.isOpeningRow
                  ? 'stmt-pill-opening'
                  : (row.entryType === 'refund'
                    ? 'stmt-pill-refund'
                    : (row.entryType === 'payment' || row.entryType === 'deposit_applied'
                      ? 'stmt-pill-payment'
                      : 'stmt-pill-charge'));
                const balColor = row.runningBalance > 0.005
                  ? '#dc2626'
                  : (row.runningBalance < -0.005 ? '#1d4ed8' : '#047857');
                return `
                  <tr class="${rowClass}">
                    <td class="stmt-num" style="text-align:right;">${stmtEsc(row.date || '-')}</td>
                    <td class="stmt-num" style="text-align:right; font-weight:700; color:#3730a3;">${stmtEsc(row.ref)}</td>
                    <td style="text-align:center;"><span class="stmt-pill ${pillClass}">${stmtEsc(row.entryTypeLabel)}</span></td>
                    <td>${stmtEsc(row.description)}</td>
                    <td style="text-align:center; color:#475569; white-space:nowrap;">${stmtEsc(row.paymentMethod || '—')}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:700; color:#b91c1c;">${row.debit !== null && row.debit > 0.005 ? stmtMoney(row.debit) : '—'}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:700; color:#047857;">${row.credit !== null && row.credit > 0.005 ? stmtMoney(row.credit) : '—'}</td>
                    <td class="stmt-num" style="text-align:center; font-weight:800; color:${balColor};">${stmtMoney(row.runningBalance)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot>
              <tr>
                <td colspan="5">إجمالي حركات الفترة والرصيد الختامي (${closingStatusLabel})</td>
                <td class="stmt-num" style="text-align:center; color:#b91c1c;">${stmtMoney(summary.periodDebits)}</td>
                <td class="stmt-num" style="text-align:center; color:#047857;">${stmtMoney(summary.periodCredits)}</td>
                <td class="stmt-num" style="text-align:center; font-size:13px; color:${closingColor};">${stmtMoney(closing)} ر.س</td>
              </tr>
            </tfoot>
          </table>
        </div>
      `;

    container.innerHTML = `
      ${stmtStyles}
      <div class="stmt-document" dir="rtl">
        <!-- Header -->
        <div class="stmt-doc-header">
          <div>
            <h2>${stmtEsc(letterhead.placeName)}</h2>
            <div style="font-size:11.8px; color:#64748b; line-height:1.6;">
              ${letterhead.address ? `<div>العنوان: ${stmtEsc(letterhead.address)}</div>` : ''}
              ${letterhead.postalCode ? `<div>الرمز البريدي: ${stmtEsc(letterhead.postalCode)}</div>` : ''}
              ${letterhead.phone ? `<div>هاتف الاستقبال: <bdi dir="ltr">${stmtEsc(letterhead.phone)}</bdi></div>` : ''}
              ${letterhead.crNumber ? `<div>الرقم الموحد: <bdi dir="ltr">${stmtEsc(letterhead.crNumber)}</bdi></div>` : ''}
            </div>
          </div>
          <div class="stmt-doc-badge-card">
            <div class="stmt-doc-badge-pill">كشف حساب عميل</div>
            <div><strong>الفترة:</strong> ${stmtEsc(periodDisplay)}</div>
            <div><strong>تاريخ الإصدار:</strong> <span class="stmt-num">${stmtEsc(printDate)}</span> — <span class="stmt-num">${stmtEsc(printTime)}</span></div>
            <div><strong>العملة:</strong> ريال سعودي (ر.س)</div>
          </div>
        </div>

        <!-- Account Holder Info & Balance Overview -->
        <div class="stmt-info-grid">
          <div class="stmt-info-box">
            <h4>بيانات العميل / النزيل</h4>
            <div><strong>الاسم:</strong> ${stmtEsc(entity.name)}</div>
            <div><strong>رقم الجوال:</strong> <bdi dir="ltr">${stmtEsc(entity.phone || '-')}</bdi></div>
            <div><strong>رقم الهوية / الجواز:</strong> <bdi dir="ltr">${stmtEsc(entity.idNumber || '-')}</bdi> • <strong>الجنسية:</strong> ${stmtEsc(entity.nationality || 'سعودي')}</div>
          </div>
          <div class="stmt-info-box">
            <h4>ملخص وضع الحساب</h4>
            <div><strong>حالة الرصيد:</strong> <span style="font-weight:800; color:${closingColor};">${stmtEsc(closingStatusLabel)}</span></div>
            <div><strong>إجمالي الحجوزات في الفترة:</strong> ${summary.bookingsCount} حجز (${summary.roomsCount} غرفة) • <strong>سندات القبض:</strong> ${summary.paymentsCount}</div>
            <div><strong>التأمين المحتجز حالياً (منفصل عن الإيراد):</strong> <strong style="color:#7c3aed;" class="stmt-num">${stmtMoney(summary.heldDepositBalance)} ر.س</strong></div>
          </div>
        </div>

        <!-- 4 Core Financial Aggregation Cards -->
        <div class="stmt-kpi-grid">
          <div class="stmt-kpi-card">
            <div class="stmt-kpi-label">الرصيد الافتتاحي المرحّل</div>
            <div class="stmt-kpi-value" style="color:#1e3a8a;">${stmtMoney(summary.openingBalance)} ر.س</div>
            <div class="stmt-kpi-sub">${period.isAllTime ? 'بداية الحساب من أول حجز' : `قبل تاريخ ${stmtEsc(period.startDate || '')}`}</div>
          </div>
          <div class="stmt-kpi-card" style="background:#eef2ff; border-color:#c7d2fe;">
            <div class="stmt-kpi-label" style="color:#3730a3;">إجمالي الحجوزات والاستحقاقات</div>
            <div class="stmt-kpi-value" style="color:#312e81;">${stmtMoney(summary.periodCharges)} ر.س</div>
            <div class="stmt-kpi-sub">${summary.bookingsCount} حجز (${summary.roomsCount} غرفة) خلال الفترة</div>
          </div>
          <div class="stmt-kpi-card" style="background:#ecfdf5; border-color:#a7f3d0;">
            <div class="stmt-kpi-label" style="color:#065f46;">صافي المدفوعات في الفترة</div>
            <div class="stmt-kpi-value" style="color:#047857;">${stmtMoney(summary.netPaidInPeriod)} ر.س</div>
            <div class="stmt-kpi-sub">مدفوع ${stmtMoney(summary.periodPayments)}${summary.periodRefunds > 0.005 ? ` − مسترد ${stmtMoney(summary.periodRefunds)}` : ''}</div>
          </div>
          <div class="stmt-kpi-card" style="background:${closing > 0.005 ? '#fef2f2' : (closing < -0.005 ? '#eff6ff' : '#ecfdf5')}; border-color:${closing > 0.005 ? '#fecaca' : (closing < -0.005 ? '#bfdbfe' : '#a7f3d0')};">
            <div class="stmt-kpi-label" style="color:${closingColor};">الرصيد الختامي المتبقي</div>
            <div class="stmt-kpi-value" style="color:${closingColor};">${stmtMoney(closing)} ر.س</div>
            <div class="stmt-kpi-sub">${stmtEsc(closingStatusLabel)}</div>
          </div>
        </div>

        <!-- Section 1: Bookings Summary -->
        <div>
          <div class="stmt-section-title">
            <span>1. ملخص الحجوزات في الفترة (${bookingsSummary.length})</span>
            <small class="stmt-no-print" style="font-weight:600; color:#64748b;">اضغط على رقم الحجز أو المجموعة لمعاينة الفاتورة</small>
          </div>
          ${bookingsTableHtml}
        </div>

        <!-- Section 2: Running-Balance Detailed Ledger -->
        <div>
          <div class="stmt-section-title">
            <span>2. كشف الحساب التفصيلي (حركة المدين والدائن والرصيد التراكمي)</span>
            <small style="font-weight:600; color:#64748b;">${ledgerEntries.length} حركة</small>
          </div>
          ${ledgerTableHtml}
        </div>

        <!-- Signatures: 'monthly' shows institutional seal; 'daily' shows Manager + Client signatures ONLY -->
        <div class="stmt-signatures ${showMonthlySeal ? 'stmt-signatures-monthly' : ''}">
          ${showMonthlySeal ? `
            <div>
              <strong>ختم المؤسسة</strong>
              ${(brand.showSeal !== false && brand.seal)
                ? `<img class="stmt-seal-img" src="${App?.Helpers?.resolveAssetPath ? App.Helpers.resolveAssetPath(brand.seal) : brand.seal}" alt="الختم">`
                : '<div class="stmt-sig-line"></div>'}
            </div>
          ` : ''}
          <div>
            <strong>${showMonthlySeal ? 'توقيع الموظف' : 'توقيع المسؤول'}</strong>
            <div class="stmt-sig-line">
              ${(showMonthlySeal && brand.showSignature !== false && brand.signature) ? `<img src="${App?.Helpers?.resolveAssetPath ? App.Helpers.resolveAssetPath(brand.signature) : brand.signature}" alt="التوقيع" style="max-height:36px; object-fit:contain;">` : ''}
            </div>
          </div>
          <div>
            <strong>توقيع العميل</strong>
            <div class="stmt-sig-line"></div>
          </div>
        </div>
      </div>
    `;
  }

  function exportStatementToExcel() {
    const data = StmtState.data;
    if (!data) return;
    if (typeof window.XLSX === 'undefined') {
      stmtToast('مكتبة تصدير Excel (SheetJS) غير متوفرة.', 'error');
      return;
    }

    try {
      const { entity, period, summary, bookingsSummary, ledgerEntries } = data;
      const periodLabel = period.isAllTime
        ? (data.allTimeRange?.firstDate ? `من ${data.allTimeRange.firstDate} إلى ${data.allTimeRange.lastDate}` : 'كامل الفترة')
        : `من ${period.startDate || '-'} إلى ${period.endDate || '-'}`;

      const wb = window.XLSX.utils.book_new();

      // Sheet 1: Account Summary
      const summarySheetRows = [
        { 'البند': 'نوع كشف الحساب', 'القيمة': 'كشف حساب عميل' },
        { 'البند': 'اسم العميل', 'القيمة': entity.name },
        { 'البند': 'رقم الجوال', 'القيمة': entity.phone || '-' },
        { 'البند': 'رقم الهوية / الجواز', 'القيمة': entity.idNumber || '-' },
        { 'البند': 'الجنسية', 'القيمة': entity.nationality || 'سعودي' },
        { 'البند': 'الفترة', 'القيمة': periodLabel },
        { 'البند': 'تاريخ العمل', 'القيمة': data.businessDate || stmtGetBizToday() },
        { 'البند': 'الرصيد الافتتاحي المرحّل (ر.س)', 'القيمة': stmtRound(summary.openingBalance) },
        { 'البند': 'إجمالي الحجوزات والاستحقاقات في الفترة (ر.س)', 'القيمة': stmtRound(summary.periodCharges) },
        { 'البند': 'إجمالي المدفوعات في الفترة (ر.س)', 'القيمة': stmtRound(summary.periodPayments) },
        { 'البند': 'إجمالي المردودات في الفترة (ر.س)', 'القيمة': stmtRound(summary.periodRefunds) },
        { 'البند': 'صافي المدفوعات في الفترة (ر.س)', 'القيمة': stmtRound(summary.netPaidInPeriod) },
        { 'البند': 'الرصيد الختامي المتبقي (ر.س)', 'القيمة': stmtRound(summary.closingBalance) },
        { 'البند': 'التأمين المحتجز حالياً (ر.س)', 'القيمة': stmtRound(summary.heldDepositBalance) },
        { 'البند': 'عدد الحجوزات في الفترة', 'القيمة': summary.bookingsCount },
        { 'البند': 'إجمالي الغرف في الفترة', 'القيمة': summary.roomsCount },
        { 'البند': 'عدد سندات القبض في الفترة', 'القيمة': summary.paymentsCount }
      ];
      const ws1 = window.XLSX.utils.json_to_sheet(summarySheetRows);
      ws1['!cols'] = [{ wch: 42 }, { wch: 32 }];
      window.XLSX.utils.book_append_sheet(wb, ws1, 'ملخص الحساب');

      // Sheet 2: Bookings Summary
      const bookingsRows = bookingsSummary.map((b) => ({
        'المرجع / الرقم': b.ref,
        'نوع الحجز': b.bookingType,
        'الغرف': b.isMultiRoomGroup ? `${b.roomsCount} غرف (${b.roomNumbers})` : b.roomNumbers,
        'تاريخ الوصول': b.checkInDate,
        'تاريخ المغادرة': b.checkOutDate,
        'إجمالي الحجز (ر.س)': stmtRound(b.totalPrice),
        'المدفوع (ر.س)': stmtRound(b.paidAmount),
        'المتبقي (ر.س)': stmtRound(b.remainingBalance),
        'الحالة': b.status
      }));
      bookingsRows.push({
        'المرجع / الرقم': 'الإجمالي',
        'نوع الحجز': '',
        'الغرف': `${bookingsSummary.length} حجز (${summary.roomsCount} غرفة)`,
        'تاريخ الوصول': '',
        'تاريخ المغادرة': '',
        'إجمالي الحجز (ر.س)': stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.totalPrice || 0), 0)),
        'المدفوع (ر.س)': stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.paidAmount || 0), 0)),
        'المتبقي (ر.س)': stmtRound(bookingsSummary.reduce((s, b) => s + Number(b.remainingBalance || 0), 0)),
        'الحالة': ''
      });
      const ws2 = window.XLSX.utils.json_to_sheet(bookingsRows);
      ws2['!cols'] = [{ wch: 16 }, { wch: 14 }, { wch: 24 }, { wch: 14 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 12 }];
      window.XLSX.utils.book_append_sheet(wb, ws2, 'ملخص الحجوزات');

      // Sheet 3: Detailed Running-Balance Ledger
      const ledgerRows = ledgerEntries.map((row) => ({
        'التاريخ': row.date || '',
        'المرجع / السند': row.ref || '',
        'نوع الحركة': row.entryTypeLabel || '',
        'البيان': row.description || '',
        'وسيلة الدفع': row.paymentMethod || '',
        'مدين - عليه (ر.س)': row.debit !== null ? stmtRound(row.debit) : '',
        'دائن - له (ر.س)': row.credit !== null ? stmtRound(row.credit) : '',
        'الرصيد التراكمي (ر.س)': stmtRound(row.runningBalance)
      }));
      ledgerRows.push({
        'التاريخ': '',
        'المرجع / السند': '',
        'نوع الحركة': 'الإجمالي الختامي',
        'البيان': 'إجمالي حركات الفترة والرصيد الختامي',
        'وسيلة الدفع': '',
        'مدين - عليه (ر.س)': stmtRound(summary.periodDebits),
        'دائن - له (ر.س)': stmtRound(summary.periodCredits),
        'الرصيد التراكمي (ر.س)': stmtRound(summary.closingBalance)
      });
      const ws3 = window.XLSX.utils.json_to_sheet(ledgerRows);
      ws3['!cols'] = [{ wch: 13 }, { wch: 20 }, { wch: 16 }, { wch: 46 }, { wch: 15 }, { wch: 16 }, { wch: 16 }, { wch: 18 }];
      window.XLSX.utils.book_append_sheet(wb, ws3, 'كشف الحساب التفصيلي');

      const filename = `${buildStatementFileBase()}.xlsx`;
      window.XLSX.writeFile(wb, filename);
      stmtToast(`تم تصدير كشف الحساب إلى Excel (${filename}) بنجاح!`, 'success');
    } catch (err) {
      stmtToast(`تعذر تصدير ملف Excel: ${err.message}`, 'error');
    }
  }

  async function shareStatementOnWhatsApp() {
    const data = StmtState.data;
    if (!data) return;
    const { entity, period, summary } = data;
    const phone = String(entity.phone || '').replace(/[^\d]/g, '');
    const cleanPhone = phone.startsWith('05') ? `966${phone.slice(1)}` : phone;
    const periodLabel = period.isAllTime
      ? (data.allTimeRange?.firstDate ? `من ${data.allTimeRange.firstDate} إلى ${data.allTimeRange.lastDate}` : 'كامل الفترة')
      : `من ${period.startDate || '-'} إلى ${period.endDate || '-'}`;

    const lines = [
      'السلام عليكم ورحمة الله وبركاته',
      `ملخص كشف الحساب: ${entity.name}`,
      `الفترة: ${periodLabel}`,
      ...(Math.abs(summary.openingBalance) > 0.005 ? [`الرصيد الافتتاحي: ${stmtMoney(summary.openingBalance)} ر.س`] : []),
      `إجمالي الحجوزات: ${stmtMoney(summary.periodCharges)} ر.س`,
      `صافي المدفوعات: ${stmtMoney(summary.netPaidInPeriod)} ر.س`,
      `الرصيد الختامي المتبقي: ${stmtMoney(summary.closingBalance)} ر.س`,
      ...(summary.heldDepositBalance > 0.005 ? [`التأمين المحتجز حالياً: ${stmtMoney(summary.heldDepositBalance)} ر.س`] : [])
    ];
    const url = cleanPhone
      ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(lines.join('\n'))}`
      : `https://wa.me/?text=${encodeURIComponent(lines.join('\n'))}`;
    await window.api.openWhatsApp(url);
  }

  function showStatementModalOnTop() {
    const modal = document.getElementById('account-statement-modal');
    if (!modal) return;
    modal.style.zIndex = '100250';
    if (modal.parentElement) modal.parentElement.appendChild(modal);
    modal.style.display = 'flex';
  }

  async function openGuestStatementModal(guestId) {
    ensureStatementModalMounted();
    StmtState.guestId = parseInt(guestId, 10);
    StmtState.startDate = '';
    StmtState.endDate = '';
    StmtState.activePreset = 'all';
    StmtState.includeCancelled = false;
    StmtState.includeOtherGroupStays = false;
    StmtState.headerProfile = 'daily';

    const startEl = document.getElementById('stmt-start-date');
    const endEl = document.getElementById('stmt-end-date');
    const cancelEl = document.getElementById('stmt-toggle-cancelled');
    const otherEl = document.getElementById('stmt-toggle-other-groups');
    const brandSel = document.getElementById('stmt-brand-profile');

    if (startEl) startEl.value = '';
    if (endEl) endEl.value = '';
    if (cancelEl) cancelEl.checked = false;
    if (otherEl) otherEl.checked = false;
    if (brandSel) brandSel.value = 'daily';

    syncPresetButtonsUI();
    showStatementModalOnTop();
    await fetchAndRenderStatement();
  }

  App.Helpers.openGuestStatementModal = openGuestStatementModal;
})(window.DashboardApp);
