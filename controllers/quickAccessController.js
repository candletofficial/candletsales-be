const User = require('../models/User');

const DEFAULT_QUICK_ACCESS = [
  { key: 'dashboard-top', label: 'Tổng quan', target: 'dashboard-top' },
  { key: 'dashboard-performance', label: 'Hiệu suất', target: 'dashboard-performance' },
  { key: 'dashboard-finance', label: 'Chi phí', target: 'dashboard-finance' },
  { key: 'dashboard-channels', label: 'Kênh bán', target: 'dashboard-channels' },
  { key: 'dashboard-products', label: 'Sản phẩm', target: 'dashboard-products' },
  { key: 'dashboard-report', label: 'Báo cáo' },
  { key: 'dashboard-settings', label: 'Cài đặt', to: '/admin/settings' },
];

const validIconKeys = new Set([
  'dashboard', 'package', 'droplet', 'truck', 'checklist', 'box', 'flask', 'store',
  'receipt', 'message', 'wallet', 'chart', 'tag', 'book', 'layout', 'users',
  'settings', 'bag', 'video', 'calculator',
]);

exports.getQuickAccess = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('quickAccess');
    if (!user) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản.' });
    const items = Array.isArray(user.quickAccess) ? user.quickAccess : DEFAULT_QUICK_ACCESS;
    return res.json({ success: true, data: items });
  } catch (error) {
    console.error('Lỗi khi tải quick access:', error);
    return res.status(500).json({ success: false, message: 'Không thể tải quick access.' });
  }
};

exports.updateQuickAccess = async (req, res) => {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length > 40) {
      return res.status(400).json({ success: false, message: 'Danh sách quick access không hợp lệ.' });
    }

    const keys = new Set();
    const sanitizedItems = [];
    for (const item of items) {
      const key = typeof item?.key === 'string' ? item.key.trim() : '';
      const label = typeof item?.label === 'string' ? item.label.trim() : '';
      const to = typeof item?.to === 'string' ? item.to.trim() : '';
      const target = typeof item?.target === 'string' ? item.target.trim() : '';
      const iconKey = typeof item?.iconKey === 'string' ? item.iconKey.trim() : '';

      if (!key || !label || key.length > 180 || label.length > 80 || keys.has(key)) {
        return res.status(400).json({ success: false, message: 'Quick access có mục bị thiếu hoặc trùng.' });
      }
      if (to && !to.startsWith('/admin/')) {
        return res.status(400).json({ success: false, message: 'Đường dẫn quick access không hợp lệ.' });
      }
      if (target && !/^[a-z0-9-]+$/i.test(target)) {
        return res.status(400).json({ success: false, message: 'Đích quick access không hợp lệ.' });
      }
      if (iconKey && !validIconKeys.has(iconKey)) {
        return res.status(400).json({ success: false, message: 'Biểu tượng quick access không hợp lệ.' });
      }

      keys.add(key);
      sanitizedItems.push({ key, label, ...(to ? { to } : {}), ...(target ? { target } : {}), ...(iconKey ? { iconKey } : {}) });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: { quickAccess: sanitizedItems } },
      { new: true, runValidators: true, select: 'quickAccess' }
    );
    if (!user) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản.' });
    return res.json({ success: true, data: user.quickAccess });
  } catch (error) {
    console.error('Lỗi khi lưu quick access:', error);
    return res.status(500).json({ success: false, message: 'Không thể lưu quick access.' });
  }
};
