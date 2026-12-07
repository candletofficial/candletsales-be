const SystemConfig = require('../models/SystemConfig');
const { triggerAutoConfirmImports } = require('../utils/inventoryHelpers');

const PRIVATE_CONFIG_KEYS = new Set(['ai_analyst_config', 'openai_api_key', 'pancake_api_config']);

exports.getConfig = async (req, res, next) => {
  try {
    const { key } = req.params;
    if (PRIVATE_CONFIG_KEYS.has(key)) {
      return res.status(403).json({ success: false, message: 'Cấu hình bảo mật chỉ truy cập qua API quản trị.' });
    }
    let config = await SystemConfig.findOne({ key });
    if (!config) {
      // Default to false if not found
      return res.status(200).json({ success: true, data: { key, value: false } });
    }
    res.status(200).json({ success: true, data: config });
  } catch (error) {
    next(error);
  }
};

exports.updateConfig = async (req, res, next) => {
  try {
    const { key } = req.params;
    if (PRIVATE_CONFIG_KEYS.has(key)) {
      return res.status(403).json({ success: false, message: 'Cấu hình bảo mật chỉ cập nhật qua API quản trị riêng.' });
    }
    const { value } = req.body;
    let config = await SystemConfig.findOne({ key });
    if (config) {
      config.value = value;
      await config.save();
    } else {
      config = await SystemConfig.create({ key, value });
    }
    if (key === 'auto_confirm_out_of_stock_imports' && value === true) {
      await triggerAutoConfirmImports();
    }
    res.status(200).json({ success: true, data: config, message: 'Cập nhật cấu hình thành công' });
  } catch (error) {
    next(error);
  }
};
