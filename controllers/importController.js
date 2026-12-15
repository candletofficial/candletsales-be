const ImportTicket = require('../models/ImportTicket');
const Material = require('../models/Material');
const SystemConfig = require('../models/SystemConfig');
const FundTransaction = require('../models/FundTransaction');
const { triggerAutoConfirmImports } = require('../utils/inventoryHelpers');

const SETTLEMENT_MODES = ['advance', 'settle_now', 'draft_settlement'];

const getFundReservation = async (excludeTicketId = null) => {
  const match = { type: 'import_payment_reservation' };
  if (excludeTicketId) match.import_ticket_id = { $ne: excludeTicketId };
  const [reserved, released] = await Promise.all([
    FundTransaction.aggregate([{ $match: match }, { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } }, { $match: { 'ticket.0': { $exists: true } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
    FundTransaction.aggregate([
      { $match: { type: 'import_payment_release', ...(excludeTicketId ? { import_ticket_id: { $ne: excludeTicketId } } : {}) } },
      { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } },
      { $match: { 'ticket.0': { $exists: true } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ])
  ]);
  return Math.max(0, (reserved[0]?.total || 0) - (released[0]?.total || 0));
};

const getFundBalance = async () => {
  const result = await FundTransaction.aggregate([{ $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }]);
  return result[0]?.totalBalance || 0;
};

const canSettle = (ticket, req) => !ticket.imported_by || !req.user || ticket.imported_by === req.user.name || ticket.imported_by === 'Admin';

const reserveOrSettleTicket = async (ticket, mode, req) => {
  const totalFundBalance = await getFundBalance();
  const reservedAmount = await getFundReservation();
  const available = totalFundBalance - reservedAmount;
  const actor = req.user?.name || ticket.imported_by || 'Admin';

  if (available < ticket.total_amount) {
    const error = new Error('Tài sản khả dụng không đủ để xử lý phiếu nhập');
    error.code = 'INSUFFICIENT_FUND';
    error.requiredAmount = ticket.total_amount - available;
    throw error;
  }

  if (mode === 'draft_settlement') {
    await FundTransaction.create({
      type: 'import_payment_reservation', amount: ticket.total_amount, fund_change: 0,
      import_ticket_id: ticket._id,
      note: `Niêm phong tiền phiếu nhập ${ticket.code || ''}`,
      created_by: actor
    });
    ticket.payment_status = 'reserved';
    ticket.reserved_amount = ticket.total_amount;
    ticket.reserved_at = new Date();
  } else if (mode === 'settle_now') {
    await FundTransaction.create({
      type: 'import_payment', amount: ticket.total_amount, fund_change: -ticket.total_amount,
      import_ticket_id: ticket._id,
      note: `Tự động tất toán phiếu nhập ${ticket.code || ''}`,
      created_by: actor
    });
    ticket.payment_status = 'settled';
  }
};

// Lấy danh sách phiếu nhập
exports.getImportTickets = async (req, res) => {
  try {
    const tickets = await ImportTicket.find()
      .populate('items.material_id', 'name sku unit price')
      .sort({ createdAt: -1 });
    res.json({ success: true, data: tickets });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi server' });
  }
};

// Tạo phiếu nhập (pending)
exports.createImportTicket = async (req, res) => {
  try {
    const { items, total_amount, settlement_mode = 'advance', note, imported_by } = req.body;
    if (!SETTLEMENT_MODES.includes(settlement_mode)) {
      return res.status(400).json({ success: false, message: 'Chế độ thanh toán không hợp lệ' });
    }
    const calculatedTotal = (items || []).reduce((sum, item) => sum + (Number(item.total_price) || 0), 0);
    if (Number(total_amount) !== calculatedTotal) {
      return res.status(400).json({ success: false, message: 'Tổng tiền phiếu nhập không hợp lệ' });
    }
    // Tính toán lại unit_price
    const formattedItems = items.map(item => ({
      ...item,
      unit_price: item.quantity > 0 ? (item.total_price / item.quantity) : 0
    }));

    // Generate random 7-digit code
    const random7Digits = Math.floor(1000000 + Math.random() * 9000000);
    const code = `PN-${random7Digits}`;

    const newTicket = new ImportTicket({
      code,
      items: formattedItems,
      total_amount,
      settlement_mode,
      note,
      imported_by: imported_by || 'Admin',
      status: 'pending'
    });

    // --- LOGIC TỰ ĐỘNG DUYỆT (AUTO CONFIRM) ---
    // Draft settlement tickets must remain pending until explicitly activated (unsealed).
    let autoConfirm = false;
    if (settlement_mode !== 'draft_settlement') {
      const config = await SystemConfig.findOne({ key: 'auto_confirm_out_of_stock_imports' });
      if (config && config.value === true) {
        // Kiểm tra xem có nguyên liệu nào trong phiếu đang hết hàng hoặc âm kho (actualStock <= 0) không
        for (const item of formattedItems) {
          const mat = await Material.findById(item.material_id);
          if (mat && Number(mat.actualStock ?? mat.stock ?? 0) <= 0) {
            autoConfirm = true;
            break;
          }
        }
      }
    }

    if (autoConfirm) {
      newTicket.status = 'completed';
      newTicket.completed_at = new Date();
      
      // Cập nhật lại số lượng kho của các nguyên liệu
      for (let item of newTicket.items) {
        const material = await Material.findById(item.material_id);
        if (material) {
          material.stock += item.quantity;
          material.actualStock += item.quantity;
          material.price = item.unit_price; 
          await material.save();
        }
      }
    }

    await newTicket.save();
    try {
      await reserveOrSettleTicket(newTicket, settlement_mode, req);
      await newTicket.save();
    } catch (error) {
      if (error.code === 'INSUFFICIENT_FUND') {
        return res.status(400).json({ success: false, code: error.code, requiredAmount: error.requiredAmount, message: error.message });
      }
      throw error;
    }
    res.status(201).json({ 
      success: true, 
      data: newTicket, 
      message: autoConfirm ? 'Tạo và tự động duyệt phiếu nhập (do có nguyên liệu hết kho)' : 'Tạo phiếu nhập thành công' 
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi server khi tạo phiếu nhập' });
  }
};

// Xác nhận đẩy hàng (chuyển sang completed)
exports.completeImportTicket = async (req, res) => {
  try {
    const ticket = await ImportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy phiếu nhập' });
    }
    if (ticket.status === 'completed') {
      return res.status(400).json({ success: false, message: 'Phiếu nhập này đã được xác nhận' });
    }

    // Cập nhật từng nguyên liệu
    if (ticket.payment_status === 'reserved' && ticket.settlement_mode === 'draft_settlement') {
      return res.status(400).json({ success: false, code: 'DRAFT_SETTLEMENT_LOCKED', message: 'Phieu dang o trang thai ban nhap tat toan; hay bat lai va tat toan truoc khi nhap hang' });
    }

    for (let item of ticket.items) {
      const material = await Material.findById(item.material_id);
      if (material) {
        material.stock += item.quantity;
        material.actualStock += item.quantity;
        material.price = item.unit_price; // Cập nhật đơn giá mới
        
        // Lưu lại sẽ kích hoạt pre('save') để cập nhật status của Material
        await material.save();
      }
    }

    ticket.status = 'completed';
    ticket.completed_at = new Date();
    await ticket.save();

    res.json({ success: true, data: ticket, message: 'Đã xác nhận đẩy hàng thành công' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi khi xác nhận đẩy hàng' });
  }
};

// Cập nhật phiếu nhập (chỉ khi pending)
exports.updateImportTicket = async (req, res) => {
  try {
    const ticket = await ImportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy phiếu nhập' });
    }
    if (ticket.status === 'completed') {
      return res.status(400).json({ success: false, message: 'Không thể sửa phiếu đã hoàn thành' });
    }

    const { items, total_amount, note, imported_by } = req.body;
    
    // Tính toán lại unit_price
    const formattedItems = items.map(item => ({
      ...item,
      unit_price: item.quantity > 0 ? (item.total_price / item.quantity) : 0
    }));

    ticket.items = formattedItems;
    ticket.total_amount = total_amount;
    ticket.note = note;
    if (imported_by) ticket.imported_by = imported_by;

    // Keep the fund reservation in sync when a draft-settlement ticket is edited.
    if (ticket.payment_status === 'reserved' && ticket.settlement_mode === 'draft_settlement') {
      const oldReserved = Number(ticket.reserved_amount || 0);
      const nextReserved = Number(total_amount || 0);
      if (oldReserved !== nextReserved) {
        const actor = req.user?.name || ticket.imported_by || 'Admin';
        await FundTransaction.create({ type: 'import_payment_release', amount: oldReserved, fund_change: 0, import_ticket_id: ticket._id, note: 'Điều chỉnh tiền niêm phong sau khi sửa phiếu nhập', created_by: actor });
        await FundTransaction.create({ type: 'import_payment_reservation', amount: nextReserved, fund_change: 0, import_ticket_id: ticket._id, note: 'Cập nhật tiền niêm phong theo phiếu nhập mới', created_by: actor });
        ticket.reserved_amount = nextReserved;
      }
    }

    await ticket.save();
    
    // populate to return full info if needed
    const updatedTicket = await ImportTicket.findById(ticket._id).populate('items.material_id', 'name sku unit price');

    res.json({ success: true, data: updatedTicket, message: 'Cập nhật phiếu nhập thành công' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi server khi cập nhật phiếu nhập' });
  }
};

// Xoá phiếu nhập
exports.deleteImportTicket = async (req, res) => {
  try {
    const ticket = await ImportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy phiếu nhập' });
    }
    if (ticket.status === 'completed') {
      return res.status(400).json({ success: false, message: 'Không thể xóa phiếu đã hoàn thành' });
    }

    const reservedAmount = Number(ticket.reserved_amount || (ticket.payment_status === 'reserved' ? ticket.total_amount : 0));
    if (reservedAmount > 0 && ticket.payment_status === 'reserved') {
      await FundTransaction.create({
        type: 'import_payment_release',
        amount: reservedAmount,
        fund_change: 0,
        import_ticket_id: ticket._id,
        note: 'Release reservation on deleted import ticket',
        created_by: req.user?.name || 'Admin'
      });
    }

    await ImportTicket.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: 'Đã xóa phiếu nhập' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi khi xóa phiếu nhập' });
  }
};

// Tất toán phiếu nhập
exports.settleImportTicket = async (req, res) => {
  try {
    const ticket = await ImportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy phiếu nhập' });
    }
    if (ticket.payment_status === 'settled') {
      return res.status(400).json({ success: false, message: 'Phiếu nhập này đã được tất toán' });
    }
    if (ticket.payment_status === 'reserved') {
      return res.status(400).json({ success: false, message: 'Phiếu đang được niêm phong; hãy kích hoạt bản nháp tất toán' });
    }

    if (ticket.imported_by && req.user && ticket.imported_by !== req.user.name && ticket.imported_by !== 'Admin') {
      return res.status(403).json({ success: false, message: 'Chỉ người tạo phiếu mới có quyền tất toán phiếu nhập này' });
    }

    // 1. Lấy số dư quỹ hiện tại
    const fundAgg = await FundTransaction.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
    ]);
    const totalFundBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;

    const reservedAmount = await getFundReservation();
    const availableFundBalance = totalFundBalance - reservedAmount;
    if (availableFundBalance < ticket.total_amount) {
      return res.status(400).json({ 
        success: false, 
        code: 'INSUFFICIENT_FUND',
        message: 'Tài sản chung không đủ tiền để tất toán phiếu nhập này. Vui lòng góp vốn hoặc rút từ doanh thu.',
        requiredAmount: ticket.total_amount - availableFundBalance
      });
    }

    // 2. Tạo giao dịch trừ tiền quỹ
    const transaction = new FundTransaction({
      type: 'import_payment',
      amount: ticket.total_amount,
      fund_change: -ticket.total_amount,
      import_ticket_id: ticket._id,
      note: `Tất toán phiếu nhập ${ticket.code || '#' + ticket._id.toString().slice(-6)}`,
      created_by: 'Admin'
    });
    await transaction.save();

    // 3. Cập nhật trạng thái phiếu nhập
    ticket.payment_status = 'settled';
    await ticket.save();

    res.json({ success: true, data: ticket, message: 'Đã tất toán phiếu nhập thành công' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi khi tất toán phiếu nhập' });
  }
};

// Kích hoạt phiếu nháp tất toán bằng số tiền thực tế
exports.activateSettlement = async (req, res) => {
  try {
    const ticket = await ImportTicket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ success: false, message: 'Không tìm thấy phiếu nhập' });
    if (ticket.payment_status !== 'reserved' || ticket.settlement_mode !== 'draft_settlement') {
      return res.status(400).json({ success: false, message: 'Phiếu không ở trạng thái bản nháp tất toán' });
    }
    if (!canSettle(ticket, req)) {
      return res.status(403).json({ success: false, message: 'Chỉ người tạo phiếu mới có quyền tất toán phiếu nhập này' });
    }
    const exactAmount = Number(req.body.exact_amount);
    if (!Number.isFinite(exactAmount) || exactAmount < 0) {
      return res.status(400).json({ success: false, message: 'Số tiền tất toán không hợp lệ' });
    }

    const reservedAmount = Number(ticket.reserved_amount || ticket.total_amount || 0);
    const extraAmount = Math.max(0, exactAmount - reservedAmount);
    if (extraAmount > 0) {
      const totalFundBalance = await getFundBalance();
      const otherReservedAmount = await getFundReservation(ticket._id);
      const availableForExtra = totalFundBalance - otherReservedAmount - reservedAmount;
      if (extraAmount > availableForExtra) {
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_FUND',
          requiredAmount: extraAmount - Math.max(0, availableForExtra),
          message: 'Tài sản chung không đủ để tất toán phần chênh lệch vượt quá số tiền niêm phong'
        });
      }
    }

    const actor = req.user?.name || ticket.imported_by || 'Admin';
    await FundTransaction.create({
      type: 'import_payment_release', amount: reservedAmount, fund_change: 0,
      import_ticket_id: ticket._id, note: `Giải phóng niêm phong phiếu nhập ${ticket.code || ''}`, created_by: actor
    });
    if (exactAmount > 0) {
      await FundTransaction.create({
        type: 'import_payment', amount: exactAmount, fund_change: -exactAmount,
        import_ticket_id: ticket._id, note: `Tất toán chính xác phiếu nhập ${ticket.code || ''}`, created_by: actor
      });
    }
    ticket.payment_status = 'settled';
    ticket.reserved_amount = 0;
    await ticket.save();

    // Sau khi mở niêm phong, kiểm tra nếu cấu hình tự động duyệt đang bật thì mới cập nhật kho
    await triggerAutoConfirmImports();
    const updatedTicket = await ImportTicket.findById(ticket._id);

    res.json({ success: true, data: updatedTicket || ticket, message: 'Đã kích hoạt và tất toán phiếu nhập' });
  } catch (err) {
    console.error('Error activating settlement:', err);
    res.status(500).json({ success: false, message: 'Lỗi khi kích hoạt tất toán phiếu nhập' });
  }
};

// Tất toán nhiều phiếu nhập cùng lúc
exports.bulkSettleImportTickets = async (req, res) => {
  try {
    const { ticketIds } = req.body;
    if (!ticketIds || !Array.isArray(ticketIds) || ticketIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Không có phiếu nào được chọn' });
    }

    const tickets = await ImportTicket.find({ _id: { $in: ticketIds }, payment_status: 'unsettled' });
    if (tickets.length === 0) {
      return res.status(400).json({ success: false, message: 'Các phiếu đã được tất toán hoặc không tồn tại' });
    }

    // Kiểm tra quyền (chỉ cho phép Admin hoặc người tạo phiếu)
    const validTickets = tickets.filter(ticket => {
      if (ticket.imported_by && req.user && ticket.imported_by !== req.user.name && ticket.imported_by !== 'Admin') {
        return false;
      }
      return true;
    });

    if (validTickets.length === 0) {
      return res.status(403).json({ success: false, message: 'Bạn không có quyền tất toán các phiếu đã chọn' });
    }

    const totalAmount = validTickets.reduce((sum, t) => sum + (t.total_amount || 0), 0);

    // Kiểm tra số dư
    const fundAgg = await FundTransaction.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
    ]);
    const totalFundBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;

    if (totalFundBalance < totalAmount) {
      return res.status(400).json({ 
        success: false, 
        code: 'INSUFFICIENT_FUND',
        message: 'Tài sản chung không đủ tiền để tất toán các phiếu nhập này. Vui lòng góp vốn hoặc rút từ doanh thu.',
        requiredAmount: totalAmount - totalFundBalance,
        totalAmount
      });
    }

    // Tất toán
    for (const ticket of validTickets) {
      const transaction = new FundTransaction({
        type: 'import_payment',
        amount: ticket.total_amount,
        fund_change: -ticket.total_amount,
        import_ticket_id: ticket._id,
        note: `Tất toán phiếu nhập ${ticket.code || '#' + ticket._id.toString().slice(-6)}`,
        created_by: req.user ? req.user.name : 'Admin'
      });
      await transaction.save();

      ticket.payment_status = 'settled';
      await ticket.save();
    }

    res.json({ success: true, count: validTickets.length, message: `Đã tất toán thành công ${validTickets.length} phiếu nhập` });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Lỗi khi tất toán nhiều phiếu nhập' });
  }
};
