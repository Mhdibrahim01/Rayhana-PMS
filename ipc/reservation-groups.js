/**
 * Rayhana ERP - Multi-Room Group Reservations (Master Folio) IPC Handlers
 * Domain: ipc/reservation-groups.js
 */

module.exports = function registerReservationGroupsIpc(ipcMain, { db, session, helpers }) {
  function requireSession() {
    return session.currentUser
      ? null
      : { success: false, error: 'غير مصرح: يرجى تسجيل الدخول أولاً.' };
  }

  async function ensureOpenBusinessDateIsCurrent() {
    if (typeof helpers?.checkBusinessDayRollover === 'function') {
      await helpers.checkBusinessDayRollover();
    }
  }

  function refreshRoomStatuses() {
    if (typeof helpers?.updateAutomatedRoomStatuses === 'function') {
      helpers.updateAutomatedRoomStatuses();
    }
  }

  ipcMain.handle('groups:get-all', async (event, params = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      const list = db.getAllReservationGroups(params || {});
      return { success: true, data: list, totalCount: list.length };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:get-by-id', async (event, groupId) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      const data = db.getReservationGroupById(groupId);
      if (!data) return { success: false, error: 'لم يتم العثور على حجز المجموعة.' };
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:get-invoice-data', async (event, groupId) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      const data = db.getGroupInvoiceData(groupId);
      if (!data) return { success: false, error: 'لم يتم العثور على بيانات فاتورة المجموعة.' };
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:create', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const userId = session.currentUser ? session.currentUser.id : null;
      const isAdmin = session.currentUser?.role === 'Admin';
      const result = db.createGroupReservation({
        ...payload,
        userId,
        overrideBan: isAdmin ? Boolean(payload.overrideBan) : false
      });
      refreshRoomStatuses();
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:add-rooms', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const userId = session.currentUser ? session.currentUser.id : null;
      const result = db.addRoomsToGroup(payload.groupId, payload.rooms || [], {
        sharedGuest: payload.sharedGuest || null,
        userId
      });
      refreshRoomStatuses();
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:add-payment', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const userId = session.currentUser ? session.currentUser.id : null;
      return db.addGroupPayment({
        ...payload,
        userId
      });
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:checkout-preview', async (event, groupId, options = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const gid = (groupId && typeof groupId === 'object') ? groupId.groupId : groupId;
      let opts = (groupId && typeof groupId === 'object') ? { ...groupId } : { ...(options || {}) };
      const isAdmin = session.currentUser && session.currentUser.role === 'Admin';
      if (!isAdmin) {
        opts = {
          ...opts,
          discountAmount: 0,
          discountReason: '',
          checkoutPolicy: 'contract',
          checkoutPolicyReason: '',
          settlementMode: null,
          customTotalAmount: null,
          settlementReason: ''
        };
      }
      const data = db.previewGroupCheckout(gid, opts);
      return { success: true, data: { ...data, isAdmin, canChoosePolicy: isAdmin, canUseCustomSettlement: isAdmin } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:checkout', async (event, groupId, options = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const gid = (groupId && typeof groupId === 'object') ? groupId.groupId : groupId;
      let opts = (groupId && typeof groupId === 'object') ? { ...groupId } : { ...(options || {}) };
      const isAdmin = session.currentUser && session.currentUser.role === 'Admin';
      if (!isAdmin) {
        opts = {
          ...opts,
          discountAmount: 0,
          discountReason: '',
          checkoutPolicy: 'contract',
          checkoutPolicyReason: '',
          settlementMode: null,
          customTotalAmount: null,
          settlementReason: ''
        };
      }
      const userId = session.currentUser ? session.currentUser.id : null;
      const result = db.checkoutGroupReservation(gid, {
        ...opts,
        userId
      });
      refreshRoomStatuses();
      return { ...result, isAdmin, canChoosePolicy: isAdmin, canUseCustomSettlement: isAdmin };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:extend-preview', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const data = db.previewGroupExtend(payload || {});
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:extend', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const userId = session.currentUser ? session.currentUser.id : null;
      const result = db.extendGroupReservation({
        ...payload,
        userId
      });
      refreshRoomStatuses();
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('groups:cancel', async (event, payload = {}) => {
    const denied = requireSession();
    if (denied) return denied;
    try {
      await ensureOpenBusinessDateIsCurrent();
      const userId = session.currentUser ? session.currentUser.id : null;
      const opts = typeof payload === 'object' ? payload : { groupId: payload };
      const result = db.cancelGroupReservation({
        ...opts,
        userId
      });
      refreshRoomStatuses();
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
};
