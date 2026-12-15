const FundTransaction = require('../models/FundTransaction');
const Order = require('../models/Order');
const ImportTicket = require('../models/ImportTicket');
const mongoose = require('mongoose');
const { groupFundHistory, filterFundHistory, LEGACY_PAIR_WINDOW_MS } = require('../utils/groupFundHistory');
const { filterOrphanOrderRevenue } = require('../utils/filterOrphanOrderRevenue');
const { getFundAccountIds, buildOrderRevenueMap } = require('../utils/carrierCodAccounts');
const { legacyUnpaidFilter, recognizedRevenueFilter } = require('../utils/fundOrderFilters');

const getRecognizedFundAccountIds = async () => {
  const [configured, historical] = await Promise.all([
    getFundAccountIds(),
    Order.distinct('revenue_account', { revenue_account: /^carrier_/ }),
  ]);
  return [...new Set([...configured, ...historical.filter(Boolean)])];
};

exports.getSummary = async (req, res) => {
  try {
    // 1. Calculate Total Fund Balance
    const fundAgg = await FundTransaction.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
    ]);
    const totalFundBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;
    const [reservedAgg, releasedAgg] = await Promise.all([
      FundTransaction.aggregate([{ $match: { type: 'import_payment_reservation' } }, { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } }, { $match: { 'ticket.0': { $exists: true } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      FundTransaction.aggregate([{ $match: { type: 'import_payment_release' } }, { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } }, { $match: { 'ticket.0': { $exists: true } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
    ]);
    const reservedImportAmount = Math.max(0, (reservedAgg[0]?.total || 0) - (releasedAgg[0]?.total || 0));
    const availableFundBalance = totalFundBalance - reservedImportAmount;
    // Get total revenue for each platform
    const completedOrders = await Order.find(recognizedRevenueFilter())
      .select('source total_price tracking_enabled payment_method shipping_carrier revenue_account custom_group custom_other_cost marketplace_reconciliation')
      .lean();

    // Get total withdrawn for each platform
    const withdrawnAgg = await FundTransaction.aggregate([
      { $match: { type: 'revenue_withdrawal' } },
      { $group: { _id: '$source', totalWithdrawn: { $sum: '$amount' } } }
    ]);

    const adjustmentAgg = await FundTransaction.aggregate([
      { $match: { type: 'platform_adjustment' } },
      { $group: { _id: '$source', totalAdjustment: { $sum: '$platform_change' } } }
    ]);

    const revenueMap = await buildOrderRevenueMap(completedOrders);
    const withdrawnMap = {};
    const adjustmentMap = {};

    withdrawnAgg.forEach(item => {
      const source = item._id || 'khác';
      withdrawnMap[source] = item.totalWithdrawn;
    });

    adjustmentAgg.forEach(item => {
      const source = item._id || 'khác';
      adjustmentMap[source] = item.totalAdjustment;
    });

    const configuredAccounts = await getFundAccountIds();
    const platforms = [...new Set([
      ...configuredAccounts,
      ...Object.keys(revenueMap).filter(platform => platform.startsWith('carrier_')),
      ...Object.keys(withdrawnMap).filter(platform => platform.startsWith('carrier_')),
      ...Object.keys(adjustmentMap).filter(platform => platform.startsWith('carrier_')),
    ])];
    const platformBalances = platforms.map(platform => {
      const totalRevenue = revenueMap[platform] || 0;
      const totalWithdrawn = withdrawnMap[platform] || 0;
      const totalAdjustment = adjustmentMap[platform] || 0;
      const availableBalance = totalRevenue - totalWithdrawn + totalAdjustment;
      
      return {
        platform,
        totalRevenue,
        totalWithdrawn,
        totalAdjustment,
        availableBalance
      };
    });

    const adminDepositsAgg = await FundTransaction.aggregate([
      { $match: { type: { $in: ['admin_deposit', 'admin_withdrawal'] } } },
      { $group: { 
          _id: '$created_by', 
          totalDeposit: { 
            $sum: { $cond: [{ $eq: ['$type', 'admin_deposit'] }, '$amount', 0] } 
          },
          totalWithdrawal: { 
            $sum: { $cond: [{ $eq: ['$type', 'admin_withdrawal'] }, '$amount', 0] } 
          },
          netDeposit: { $sum: '$fund_change' }
        } 
      },
      { $sort: { netDeposit: -1 } }
    ]);

    const adminDeposits = adminDepositsAgg.map(item => ({
      admin: item._id || 'Unknown',
      totalDeposit: item.totalDeposit,
      totalWithdrawal: item.totalWithdrawal,
      netDeposit: item.netDeposit
    }));

    // 4. Tính tổng nợ phiếu nhập chưa tất toán (payment_status = 'unsettled' hoặc không có)
    const importDebtAgg = await ImportTicket.aggregate([
      { $match: { payment_status: { $ne: 'settled' } } },
      { $group: { _id: null, totalDebt: { $sum: {
        $cond: [
          { $eq: ['$payment_status', 'reserved'] },
          { $max: [0, { $subtract: ['$total_amount', { $ifNull: ['$reserved_amount', '$total_amount'] }] }] },
          '$total_amount',
        ],
      } } } }
    ]);
    const totalImportDebt = importDebtAgg.length > 0 ? importDebtAgg[0].totalDebt : 0;

    // Reconciled Shopee orders use Pancake's money state. Older records and
    // other channels retain the previous order/payment fallback.
    const [legacyUnpaidOrders, shopeePendingOrders] = await Promise.all([
      Order.find(legacyUnpaidFilter())
        .select('source total_price payment_method shipping_carrier revenue_account custom_group custom_other_cost')
        .lean(),
      Order.find({
        source: 'shopee',
        status: { $nin: ['cancelled', 'returned'] },
        delivery_status: { $nin: ['returning', 'returned', 'failed', 'cancelled'] },
        'marketplace_reconciliation.settlement_state': { $in: ['pending', 'expected'] },
        is_replacement: { $ne: true },
        is_seeding: { $ne: true },
      })
        .select('source total_price payment_method shipping_carrier revenue_account custom_group custom_other_cost marketplace_reconciliation')
        .lean(),
    ]);
    const useReconciledAmount = order => ({
      ...order,
      total_price: Number(order.marketplace_reconciliation?.amount ?? order.total_price ?? 0),
    });
    const unpaidOrders = [...legacyUnpaidOrders, ...shopeePendingOrders.map(useReconciledAmount)];
    const unpaidByAccount = await buildOrderRevenueMap(unpaidOrders);
    const totalUnpaidAmount = Object.values(unpaidByAccount)
      .reduce((sum, amount) => sum + Number(amount || 0), 0);
    const commonUnpaidAmount = unpaidByAccount.common || 0;

    platformBalances.forEach((account) => {
      account.unpaidAmount = unpaidByAccount[account.platform] || 0;
    });

    res.json({
      success: true,
      data: {
        totalFundBalance,
        reservedImportAmount,
        availableFundBalance,
        platformBalances,
        adminDeposits,
        totalImportDebt,
        totalUnpaidAmount,
        commonUnpaidAmount,
      }
    });
  } catch (error) {
    console.error('Error in getSummary:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi tải thông tin quỹ' });
  }
};

exports.getTransactions = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limitParam = parseInt(req.query.limit);
    const limit = isNaN(limitParam) ? 20 : limitParam;
    const skip = limit > 0 ? (page - 1) * limit : 0;
    const filter = {};
    if (req.query.startDate || req.query.endDate) {
      filter.createdAt = {};
      if (req.query.startDate) {
        filter.createdAt.$gte = new Date(new Date(req.query.startDate).getTime() - LEGACY_PAIR_WINDOW_MS);
      }
      if (req.query.endDate) {
        filter.createdAt.$lte = new Date(new Date(req.query.endDate).getTime() + LEGACY_PAIR_WINDOW_MS);
      }
    }

    const records = await FundTransaction.find(filter)
      .populate({ path: 'import_ticket_id', select: 'code' })
      .populate('related_transaction_id')
      .sort({ createdAt: -1 })
      .lean();

    // Do not show reservation history for import tickets that were deleted.
    // The ledger row is retained for audit, but it is no longer an active
    // transaction in the fund history view.
    const visibleRecords = records.filter(record => (
      !['import_payment_reservation', 'import_payment_release'].includes(record.type)
      || Boolean(record.import_ticket_id)
    ));

    // Include the topup if its withdrawal falls in the selected window but the
    // second ledger write completed later, outside that window.
    const withdrawalIds = visibleRecords.filter(record => record.type === 'revenue_withdrawal').map(record => record._id);
    if (withdrawalIds.length) {
      const linkedTopups = await FundTransaction.find({ type: 'ad_topup', related_transaction_id: { $in: withdrawalIds } })
        .populate('related_transaction_id').lean();
      const existingIds = new Set(visibleRecords.map(record => String(record._id)));
      visibleRecords.push(...linkedTopups.filter(record => !existingIds.has(String(record._id))));
    }

    // Filter and paginate logical actions, not their individual ledger entries.
    const validRecords = await filterOrphanOrderRevenue(visibleRecords);
    const history = filterFundHistory(groupFundHistory(validRecords), req.query);
    const total = history.length;
    const transactions = limit > 0 ? history.slice(skip, skip + limit) : history;

    res.json({
      success: true,
      data: {
        transactions,
        totalPages: limit > 0 ? Math.ceil(total / limit) : (total > 0 ? 1 : 0),
        currentPage: page,
        totalItems: total
      }
    });
  } catch (error) {
    console.error('Error in getTransactions:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi tải lịch sử giao dịch' });
  }
};

exports.deposit = async (req, res) => {
  try {
    const { amount, note, created_by } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền góp vốn không hợp lệ' });
    }

    const transaction = new FundTransaction({
      type: 'admin_deposit',
      amount,
      fund_change: amount, // Positive for deposit
      note,
      created_by: created_by || 'Admin'
    });

    await transaction.save();

    res.json({ success: true, message: 'Góp vốn thành công', data: transaction });
  } catch (error) {
    console.error('Error in deposit:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi góp vốn' });
  }
};

exports.withdrawCapital = async (req, res) => {
  try {
    const { amount, note, created_by } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền rút không hợp lệ' });
    }

    const fundAgg = await FundTransaction.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
    ]);
    const totalFundBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;
    const [reservedAgg, releasedAgg] = await Promise.all([
      FundTransaction.aggregate([{ $match: { type: 'import_payment_reservation' } }, { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } }, { $match: { 'ticket.0': { $exists: true } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      FundTransaction.aggregate([{ $match: { type: 'import_payment_release' } }, { $lookup: { from: 'importtickets', localField: 'import_ticket_id', foreignField: '_id', as: 'ticket' } }, { $match: { 'ticket.0': { $exists: true } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
    ]);
    const reservedImportAmount = Math.max(0, (reservedAgg[0]?.total || 0) - (releasedAgg[0]?.total || 0));
    const availableFundBalance = totalFundBalance - reservedImportAmount;

    if (amount > availableFundBalance) {
      return res.status(400).json({ success: false, message: 'Số tiền rút vượt quá tài sản khả dụng do có tiền đang niêm phong cho phiếu nhập' });
    }

    const transaction = new FundTransaction({
      type: 'admin_withdrawal',
      amount,
      fund_change: -amount,
      note,
      created_by: created_by || 'Admin'
    });

    await transaction.save();

    res.json({ success: true, message: 'Rút vốn thành công', data: transaction });
  } catch (error) {
    console.error('Error in withdrawCapital:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi rút vốn' });
  }
};

exports.withdrawRevenue = async (req, res) => {
  try {
    const { source, amount, fee, note, created_by } = req.body;

    const fundAccounts = await getRecognizedFundAccountIds();
    if (!fundAccounts.includes(source)) {
      return res.status(400).json({ success: false, message: 'Nền tảng không hợp lệ' });
    }

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền rút không hợp lệ' });
    }

    const numFee = fee ? Number(fee) : 0;
    if (numFee < 0) {
      return res.status(400).json({ success: false, message: 'Phí không hợp lệ' });
    }

    // Double check if available balance is sufficient
    const completedOrders = await Order.find(recognizedRevenueFilter())
      .select('source total_price tracking_enabled payment_method shipping_carrier revenue_account')
      .lean();
    const revenueMap = await buildOrderRevenueMap(completedOrders);
    const totalRevenue = revenueMap[source] || 0;

    const withdrawnAgg = await FundTransaction.aggregate([
      { $match: { type: 'revenue_withdrawal', source } },
      { $group: { _id: null, totalWithdrawn: { $sum: '$amount' } } }
    ]);
    const totalWithdrawn = withdrawnAgg.length > 0 ? withdrawnAgg[0].totalWithdrawn : 0;

    const availableBalance = totalRevenue - totalWithdrawn;

    if (amount > availableBalance) {
      return res.status(400).json({ success: false, message: `Số dư khả dụng trên ${source} không đủ để rút` });
    }

    const fundChange = amount - numFee;

    const transaction = new FundTransaction({
      type: 'revenue_withdrawal',
      amount,
      fee: numFee,
      fund_change: fundChange,
      source,
      note,
      created_by: created_by || 'Admin'
    });

    await transaction.save();

    res.json({ success: true, message: 'Rút tiền thành công', data: transaction });
  } catch (error) {
    console.error('Error in withdrawRevenue:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi rút tiền' });
  }
};

exports.syncFund = async (req, res) => {
  try {
    const { target, newAmount, note, created_by } = req.body;
    if (newAmount === undefined || newAmount < 0) {
      return res.status(400).json({ success: false, message: 'Số tiền mới không hợp lệ' });
    }

    if (target === 'total_fund') {
      const fundAgg = await FundTransaction.aggregate([
        { $group: { _id: null, totalBalance: { $sum: '$fund_change' } } }
      ]);
      const currentBalance = fundAgg.length > 0 ? fundAgg[0].totalBalance : 0;
      const diff = newAmount - currentBalance;

      if (diff !== 0) {
        const transaction = new FundTransaction({
          type: 'system_adjustment',
          amount: Math.abs(diff),
          fund_change: diff,
          note: note || 'Đồng bộ hệ thống (Tổng tài sản chung)',
          created_by: created_by || 'Admin'
        });
        await transaction.save();
      }
      return res.json({ success: true, message: 'Đồng bộ tài sản chung thành công' });
    } else if ((await getRecognizedFundAccountIds()).includes(target)) {
      // Calculate current platform balance
      const completedOrders = await Order.find(recognizedRevenueFilter())
        .select('source total_price tracking_enabled payment_method shipping_carrier revenue_account')
        .lean();
      const revenueMap = await buildOrderRevenueMap(completedOrders);
      const totalRevenue = revenueMap[target] || 0;

      const withdrawnAgg = await FundTransaction.aggregate([
        { $match: { type: 'revenue_withdrawal', source: target } },
        { $group: { _id: null, totalWithdrawn: { $sum: '$amount' } } }
      ]);
      const totalWithdrawn = withdrawnAgg.length > 0 ? withdrawnAgg[0].totalWithdrawn : 0;

      const adjustmentAgg = await FundTransaction.aggregate([
        { $match: { type: 'platform_adjustment', source: target } },
        { $group: { _id: null, totalAdjustment: { $sum: '$platform_change' } } }
      ]);
      const totalAdjustment = adjustmentAgg.length > 0 ? adjustmentAgg[0].totalAdjustment : 0;

      const currentBalance = totalRevenue - totalWithdrawn + totalAdjustment;
      const diff = newAmount - currentBalance;

      if (diff !== 0) {
        const transaction = new FundTransaction({
          type: 'platform_adjustment',
          amount: Math.abs(diff),
          fund_change: 0,
          platform_change: diff,
          source: target,
          note: note || `Đồng bộ hệ thống (Nền tảng ${target})`,
          created_by: created_by || 'Admin'
        });
        await transaction.save();
      }
      return res.json({ success: true, message: `Đồng bộ số dư ${target} thành công` });
    } else {
      return res.status(400).json({ success: false, message: 'Mục tiêu đồng bộ không hợp lệ' });
    }
  } catch (error) {
    console.error('Error in syncFund:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi đồng bộ tài sản' });
  }
};

exports.deleteAllTransactions = async (req, res) => {
  try {
    // Xoá tất cả lịch sử giao dịch hiện tại
    await FundTransaction.deleteMany({});

    // Vì số dư khả dụng của nền tảng = tổng doanh thu (Order) - rút - điều chỉnh.
    // Xoá lịch sử làm rút/điều chỉnh = 0 -> số dư nền tảng sẽ bị đội lên bằng tổng doanh thu từ trước đến nay.
    // Để reset số dư nền tảng về 0, ta cần chèn 1 giao dịch điều chỉnh âm đúng bằng tổng doanh thu.
    const completedOrders = await Order.find(recognizedRevenueFilter())
      .select('source total_price tracking_enabled payment_method shipping_carrier revenue_account')
      .lean();
    const revenueMap = await buildOrderRevenueMap(completedOrders);

    const adjustmentTransactions = [];
    Object.entries(revenueMap).forEach(([source, totalRevenue]) => {
      
      if (totalRevenue > 0) {
        adjustmentTransactions.push({
          type: 'platform_adjustment',
          amount: totalRevenue,
          fund_change: 0,
          platform_change: -totalRevenue,
          source: source,
          note: `Hệ thống tự động Reset số dư về 0`,
          created_by: 'System'
        });
      }
    });

    if (adjustmentTransactions.length > 0) {
      await FundTransaction.insertMany(adjustmentTransactions);
    }

    res.json({ success: true, message: 'Đã xoá toàn bộ lịch sử và reset số dư về 0' });
  } catch (error) {
    console.error('Error in deleteAllTransactions:', error);
    res.status(500).json({ success: false, message: 'Lỗi khi xoá lịch sử giao dịch' });
  }
};
