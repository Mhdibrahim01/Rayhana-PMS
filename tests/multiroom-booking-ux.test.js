'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function createFakeElement(id = '', tagName = 'DIV') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    id,
    tagName,
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: {},
    parentElement: null,
    children: [],
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c)
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent: async (ev, eventObj = {}) => {
      const fns = listeners.get(ev) || [];
      const payload = {
        target: el,
        preventDefault: () => {},
        stopPropagation: () => {},
        ...eventObj
      };
      for (const fn of fns) {
        await fn(payload);
      }
    },
    appendChild: (child) => {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    prepend: (child) => {
      child.parentElement = el;
      el.children.unshift(child);
      return child;
    },
    focus: () => {},
    closest: (selector) => {
      if (selector.startsWith('#') && el.id === selector.slice(1)) return el;
      if (selector.startsWith('.') && classes.has(selector.slice(1))) return el;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
  return el;
}

function loadGroupsUiHarness(apiMock) {
  const elements = new Map();
  const docListeners = new Map();
  const toasts = [];

  const ensureEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, createFakeElement(id));
    }
    return elements.get(id);
  };

  // Pre-register every ID inside the mounted modals so getElementById finds them
  const modalIds = [
    'group-modals-host', 'corp-booking-modal', 'corp-booking-form',
    'grp-bk-guest-search', 'grp-bk-guest-suggestions', 'grp-bk-ban-banner',
    'grp-bk-ban-text', 'grp-bk-ban-override-wrap', 'grp-bk-ban-override',
    'grp-bk-guest-name', 'grp-bk-guest-phone', 'grp-bk-guest-id',
    'grp-bk-guest-nationality', 'grp-bk-guest-nationality-custom',
    'corp-bk-per-room-guests', 'grp-bk-linked-badge', 'corp-bk-type',
    'corp-bk-checkin', 'corp-bk-checkout', 'corp-bk-checkout-wrap',
    'corp-bk-months', 'corp-bk-months-wrap', 'corp-bk-selected-count',
    'corp-bk-available-only', 'corp-bk-room-search', 'corp-bk-room-picker',
    'corp-bk-selected-wrap', 'corp-bk-selected-tbody', 'corp-bk-discount',
    'corp-bk-discount-reason', 'corp-bk-paid', 'corp-bk-deposit',
    'corp-bk-paymethod', 'corp-bk-notes', 'corp-sum-rooms', 'corp-sum-gross',
    'corp-sum-discount', 'corp-sum-net', 'corp-sum-rem',
    'corp-booking-submit-btn', 'btn-res-multiroom-booking'
  ];
  modalIds.forEach(ensureEl);
  ensureEl('corp-bk-available-only').checked = true;

  const body = createFakeElement('body', 'BODY');
  body.appendChild = (child) => {
    if (child.id) elements.set(child.id, child);
    return child;
  };

  const documentMock = {
    readyState: 'complete',
    body,
    createElement: (tag) => createFakeElement('', tag.toUpperCase()),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    }
  };

  const windowMock = {
    api: apiMock,
    showToast: (msg, type) => toasts.push({ msg, type }),
    DashboardApp: {
      State: {
        businessDate: '2026-08-10',
        roomsCache: [],
        currentUser: { id: 1, username: 'admin', role: 'Admin' }
      },
      Helpers: {
        roundMoney: (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100
      }
    }
  };

  const code = fs.readFileSync(path.join(ROOT, 'src/renderer/dashboard-groups.js'), 'utf8');
  vm.runInNewContext(code, {
    window: windowMock,
    document: documentMock,
    Intl,
    Map,
    Set,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    Object,
    encodeURIComponent,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {}
  }, { filename: 'dashboard-groups.js' });

  return { window: windowMock, document: documentMock, elements, toasts };
}

test('Normal booking modal contains switch-to-multiroom button and quick guest search bar without inline handlers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/pages/dashboard.html'), 'utf8');
  assert.match(html, /id="btn-switch-to-multiroom"/);
  assert.doesNotMatch(html, /id="btn-switch-to-multiroom"[^>]*onclick=/i);
  assert.match(html, /id="res-guest-quick-search"/);
  assert.match(html, /id="res-guest-quick-suggestions"/);

  const reservationsJs = fs.readFileSync(path.join(ROOT, 'src/renderer/dashboard-reservations.js'), 'utf8');
  assert.match(reservationsJs, /getElementById\('btn-switch-to-multiroom'\)/);
  assert.match(reservationsJs, /openMultiRoomBookingModal\(draft\)/);
  assert.match(reservationsJs, /getElementById\('res-guest-quick-search'\)/);
  assert.match(reservationsJs, /runResGuestQuickSearch/);
  assert.match(reservationsJs, /getGuestsPaginated/);
});

test('Multi-room quick search calls getGuestsPaginated by name/phone/ID and populates suggestions', async () => {
  const calls = [];
  const sampleGuests = [
    { id: 11, name: 'خالد المنصور', phone: '0551112233', id_number: '1012345678', nationality: 'سعودي', is_banned: 0, total_stays: 3 },
    { id: 12, name: 'خالد السالم', phone: '0559998877', id_number: '1087654321', nationality: 'مصري', is_banned: 1, ban_reason: 'تأخر متكرر', total_stays: 1 }
  ];

  const harness = loadGroupsUiHarness({
    getAllRooms: async () => ({ success: true, data: [{ id: 1, room_number: '101', type: 'مفردة', status: 'متاحة', price_per_night: 200, monthly_price: 3000 }] }),
    getGuestsPaginated: async (params) => {
      calls.push(params);
      return { success: true, data: sampleGuests, totalCount: sampleGuests.length };
    },
    searchGuest: async () => ({ success: true, guest: null })
  });

  await harness.window.DashboardApp.Helpers.openMultiRoomBookingModal();

  const searchInput = harness.elements.get('grp-bk-guest-search');
  searchInput.value = 'خالد';
  await searchInput.dispatchEvent('input', { target: searchInput });
  await new Promise((r) => setImmediate(r));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].search, 'خالد');

  const suggestions = harness.elements.get('grp-bk-guest-suggestions');
  assert.equal(suggestions.style.display, 'block');
  assert.equal(suggestions._items.length, 2);
  assert.match(suggestions.innerHTML, /خالد المنصور/);
  assert.match(suggestions.innerHTML, /1012345678/);
  assert.match(suggestions.innerHTML, /محظور/);

  // Pressing Enter picks first suggestion and fills all customer fields
  await searchInput.dispatchEvent('keydown', { key: 'Enter', target: searchInput });
  assert.equal(harness.elements.get('grp-bk-guest-name').value, 'خالد المنصور');
  assert.equal(harness.elements.get('grp-bk-guest-phone').value, '0551112233');
  assert.equal(harness.elements.get('grp-bk-guest-id').value, '1012345678');
  assert.equal(harness.elements.get('grp-bk-guest-nationality').value, 'سعودي');
  assert.equal(harness.elements.get('grp-bk-linked-badge').style.display, 'inline-block');
});

test('Multi-room National ID and Phone inputs auto-fill returning guest data and show ban warning', async () => {
  const searchCalls = [];
  const guestsById = {
    '1099887766': {
      id: 21,
      name: 'أحمد العتيبي',
      phone: '0504445566',
      id_number: '1099887766',
      nationality: 'مصري',
      is_banned: 0,
      total_stays: 4
    },
    '2011223344': {
      id: 22,
      name: 'عميل محظور للاختبار',
      phone: '0507778899',
      id_number: '2011223344',
      nationality: 'سعودي',
      is_banned: 1,
      ban_reason: 'إتلاف ممتلكات',
      total_stays: 2
    }
  };

  const harness = loadGroupsUiHarness({
    getAllRooms: async () => ({ success: true, data: [{ id: 1, room_number: '101', type: 'مفردة', status: 'متاحة', price_per_night: 200, monthly_price: 3000 }] }),
    getGuestsPaginated: async () => ({ success: true, data: [] }),
    searchGuest: async (query) => {
      searchCalls.push(query);
      if (query && query.id_number && guestsById[query.id_number]) {
        return { success: true, guest: guestsById[query.id_number] };
      }
      if (query && query.phone === '0507778899') {
        return { success: true, guest: guestsById['2011223344'] };
      }
      return { success: true, guest: null };
    }
  });

  await harness.window.DashboardApp.Helpers.openMultiRoomBookingModal();

  // 1. Type National ID (even with Arabic-Indic digits!) -> auto-fills Name, Phone, Nationality
  const idInput = harness.elements.get('grp-bk-guest-id');
  idInput.value = '١٠٩٩٨٨٧٧٦٦';
  await idInput.dispatchEvent('blur', { target: idInput });
  await new Promise((r) => setImmediate(r));

  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].phone, '');
  assert.equal(searchCalls[0].id_number, '1099887766');
  assert.equal(harness.elements.get('grp-bk-guest-name').value, 'أحمد العتيبي');
  assert.equal(harness.elements.get('grp-bk-guest-phone').value, '0504445566');
  assert.equal(harness.elements.get('grp-bk-guest-nationality').value, 'مصري');
  assert.equal(harness.elements.get('grp-bk-ban-banner').style.display, 'none');

  // 2. Now type banned guest phone -> switches cleanly to banned guest and shows Ban Banner + Admin override
  const phoneInput = harness.elements.get('grp-bk-guest-phone');
  phoneInput.value = '0507778899';
  await phoneInput.dispatchEvent('blur', { target: phoneInput });
  await new Promise((r) => setImmediate(r));

  assert.equal(harness.elements.get('grp-bk-guest-name').value, 'عميل محظور للاختبار');
  assert.equal(harness.elements.get('grp-bk-guest-id').value, '2011223344');
  assert.equal(harness.elements.get('grp-bk-ban-banner').style.display, 'block');
  assert.equal(harness.elements.get('grp-bk-ban-override-wrap').style.display, 'inline-flex');
});

test('Switching from normal booking modal transfers draft room, custom rate, dates, and guest cleanly', async () => {
  const harness = loadGroupsUiHarness({
    getAllRooms: async () => ({
      success: true,
      data: [
        { id: 5, room_number: '205', type: 'جناح', status: 'متاحة', price_per_night: 300, monthly_price: 4500 },
        { id: 6, room_number: '206', type: 'مفردة', status: 'متاحة', price_per_night: 180, monthly_price: 2800 }
      ]
    }),
    getGuestsPaginated: async () => ({ success: true, data: [] }),
    searchGuest: async (q) => {
      if (q && q.id_number === '1055443322') {
        return {
          success: true,
          guest: { id: 44, name: 'فهد الشمري', phone: '0552223344', id_number: '1055443322', nationality: 'سعودي', is_banned: 0, total_stays: 5 }
        };
      }
      return { success: true, guest: null };
    }
  });

  await harness.window.DashboardApp.Helpers.openMultiRoomBookingModal({
    isDraft: true,
    guestName: 'فهد الشمري',
    guestPhone: '0552223344',
    guestIdNumber: '1055443322',
    guestNationality: 'سعودي',
    bookingType: 'عادي',
    roomId: 5,
    customRate: 275,
    checkInDate: '2026-08-10',
    checkOutDate: '2026-08-12',
    discountAmount: 50,
    discountReason: 'عميل مميز',
    paidAmount: 200,
    depositAmount: 100,
    paymentMethod: 'تحويل بنكي'
  });
  await new Promise((r) => setImmediate(r));

  assert.equal(harness.elements.get('corp-booking-modal').style.display, 'flex');
  assert.equal(harness.elements.get('grp-bk-guest-name').value, 'فهد الشمري');
  assert.equal(harness.elements.get('grp-bk-guest-phone').value, '0552223344');
  assert.equal(harness.elements.get('grp-bk-guest-id').value, '1055443322');
  assert.equal(harness.elements.get('grp-bk-linked-badge').style.display, 'inline-block');
  assert.equal(harness.elements.get('corp-bk-selected-count').textContent, '1');
  assert.equal(harness.elements.get('corp-sum-rooms').textContent, '1');
  // 2 nights * 275 = 550 gross - 50 discount = 500 net - 200 paid = 300 rem
  assert.equal(harness.elements.get('corp-sum-gross').textContent, '550.00 ر.س');
  assert.equal(harness.elements.get('corp-sum-net').textContent, '500.00 ر.س');
  assert.equal(harness.elements.get('corp-sum-rem').textContent, '300.00 ر.س');
  assert.equal(harness.elements.get('corp-bk-paymethod').value, 'تحويل بنكي');
});

test('Multi-room UI never uses native browser confirm/alert/prompt dialogs (prevents Windows Electron input focus freeze)', () => {
  const groupsJs = fs.readFileSync(path.join(ROOT, 'src/renderer/dashboard-groups.js'), 'utf8');
  assert.doesNotMatch(groupsJs, /\bwindow\.(?:confirm|alert|prompt)\s*\(/);
  assert.doesNotMatch(groupsJs, /(?:^|[^.\w])(?:confirm|alert|prompt)\s*\(/m);
  assert.match(groupsJs, /showConfirmDialog/);
});
