const ImportTicket = require('../models/ImportTicket');
const Material = require('../models/Material');
const SystemConfig = require('../models/SystemConfig');
const FundTransaction = require('../models/FundTransaction');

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
    const { items, total_amount, note, imported_by } = req.body;
    
    // items: [{ material_id, quantity, total_price }]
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
      note,
      imported_by: imported_by || 'Admin',
      status: 'pending'
    });

    // --- LOGIC TỰ ĐỘNG DUYỆT (AUTO CONFIRM) ---
    let autoConfirm = false;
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

    if (ticket.imported_by && req.user && ticket.imported_by !== req.user.name && ticket.imported_by !== 'Admin') {
      return res.status(403).json({ success: false, message: 'Chỉ người tạo phiếu mới có quyền tất toán phiếu nhập này' });
    }

    // 1. Lấy số dư quỹ hiện tại
    const fundAgg = await FundTransaction.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
    ]);
    const totalFundBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;

    if (totalFundBalance < ticket.total_amount) {
      return res.status(400).json({ 
        success: false, 
        code: 'INSUFFICIENT_FUND',
        message: 'Tài sản chung không đủ tiền để tất toán phiếu nhập này. Vui lòng góp vốn hoặc rút từ doanh thu.',
        requiredAmount: ticket.total_amount - totalFundBalance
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

// Tất toán nhiều phiếu nhập cùng lúc
exports.bulkSettleImportTickets = async (req, res) => {
  try {
    const { ticketIds } = req.body;
    if (!ticketIds || !Array.isArray(ticketIds) || ticketIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Không có phiếu nào được chọn' });
    }

    const tickets = await ImportTicket.find({ _id: { $in: ticketIds }, payment_status: { $ne: 'settled' } });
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
