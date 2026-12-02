const {
  getReconciliationStatus,
  getConfigurationSummary,
  checkPancakeConfiguration,
  deleteStoredConfiguration,
  loadConfiguration,
  reconcileShopee,
  saveConfiguration,
} = require('../services/pancakeReconciliationService');

exports.getStatus = async (req, res) => {
  try {
    const data = await getReconciliationStatus();
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error loading Pancake reconciliation status:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Không thể tải trạng thái đối soát Shopee',
    });
  }
};

exports.run = async (req, res) => {
  try {
    const data = await reconcileShopee({
      full: req.body?.full === true,
      lookbackDays: req.body?.lookbackDays,
    });
    res.json({
      success: true,
      data,
      message: 'Đã kiểm tra mã đơn Pancake ở chế độ chỉ đọc. Dữ liệu tiền Shopee không bị thay đổi.',
    });
  } catch (error) {
    console.error('Error reconciling Pancake Shopee orders:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Đối soát Shopee/Pancake thất bại',
    });
  }
};

exports.getConfig = async (req, res) => {
  try {
    res.json({ success: true, data: await getConfigurationSummary() });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Không thể tải cấu hình Pancake' });
  }
};

exports.updateConfig = async (req, res) => {
  try {
    const data = await saveConfiguration(req.body || {});
    res.json({ success: true, data, message: `Đã kết nối Pancake${data.shopName ? `: ${data.shopName}` : ''}` });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Không thể lưu cấu hình Pancake' });
  }
};

exports.testConfig = async (req, res) => {
  try {
    const current = await getConfigurationSummary();
    const apiKey = String(req.body?.apiKey || '').trim();
    if (!apiKey && !current.hasApiKey) return res.status(400).json({ success: false, message: 'Vui lòng nhập API key Pancake.' });
    const loaded = apiKey ? null : await loadConfiguration();
    const data = await checkPancakeConfiguration({
      apiKey: apiKey || loaded?.apiKey,
      shopId: req.body?.shopId || current.shopId,
    });
    res.json({ success: true, data, message: `Kết nối thành công: ${data.shopName}` });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Không thể kết nối Pancake' });
  }
};

exports.deleteConfig = async (req, res) => {
  try {
    const data = await deleteStoredConfiguration();
    res.json({ success: true, data, message: 'Đã xóa cấu hình Pancake lưu trong hệ thống' });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Không thể xóa cấu hình Pancake' });
  }
};
