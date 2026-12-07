const Order = require('../models/Order');
const Product = require('../models/Product');
const { skuIngredients, skuUsesBaseFormula } = require('../utils/productIngredients');
const Material = require('../models/Material');
const FundTransaction = require('../models/FundTransaction');
const orderController = require('./orderController');
const { buildMaterialDeductions } = orderController;
const { classifyPancakeStatus } = require('../utils/pancakeOrderStatus');
const { applyPancakeCustomerDetails } = require('../utils/pancakeCustomerDetails');
const { getEnabledCarrierIds, resolveOrderRevenueAccount } = require('../utils/carrierCodAccounts');
const {
  isShopeePancakeOrder,
  isPancakeOrderSettled,
  pancakeOrderAmount,
  hasPancakeOrderAmount,
  pancakePaidAt,
  pancakeShopeeStatus,
} = require('../utils/pancakeSettlement');
const { mapPancakeOrderItems, inferPancakeShippingMethod } = require('../utils/pancakeOrderItems');
const { settleShopeeOrder } = require('../services/shopeeSettlementService');

const revenueAccountForOrder = async order => {
  const snapshot = typeof order?.toObject === 'function' ? order.toObject() : { ...order };
  return resolveOrderRevenueAccount({ ...snapshot, revenue_account: '' }, await getEnabledCarrierIds());
};

const syncCompletedOrderRevenue = async (order, amount) => {
  const revenueAmount = Number(amount || order.total_price || 0);
  if (revenueAmount <= 0) return;
  const revenueAccount = await revenueAccountForOrder(order);
  order.revenue_account = revenueAccount;

  await FundTransaction.findOneAndUpdate(
    { order_id: order._id, type: 'order_revenue' },
    {
      amount: revenueAmount,
      fund_change: 0,
      platform_change: revenueAmount,
      source: revenueAccount,
      order_id: order._id,
      note: `Doanh thu đơn hàng ${order.orderId}`,
      created_by: 'System',
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const collectionFilter = { order_id: order._id, type: 'revenue_withdrawal', note: /^Tự động chuyển doanh thu / };
  if (revenueAccount === 'common') {
    await FundTransaction.findOneAndUpdate(
      collectionFilter,
      {
        amount: revenueAmount,
        fee: 0,
        fund_change: revenueAmount,
        source: 'common',
        order_id: order._id,
        note: `Tự động chuyển doanh thu đơn ${order.orderId} vào tài sản chung`,
        created_by: 'System',
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } else {
    await FundTransaction.deleteMany(collectionFilter);
  }
};

// Helper to generate a random order ID
const generateOrderId = () => `DH-${Math.floor(1000000 + Math.random() * 9000000)}`;

/**
 * Kiểm tra xem đơn hàng có được xác nhận là "Đã thu tiền / Đã đối soát" hay không.
 * Áp dụng cho cả đợt tạo mới và cập nhật đơn hàng từ Pancake webhook.
 *
 * Timeline Shopee:
 *   COMPLETED (shopee_status) = ghi nhận Shopee đã thanh toán theo quy tắc của shop.
 *   status=16 "Đã đối soát"   = Shopee thực sự chuyển tiền vào tài khoản → MỚI là hoàn thành
 *
 * NOTE: status=3 (Received / TO_CONFIRM_RECEIVE) — chưa nhận tiền.
 * NOTE: status=8 (Packaging) — đóng gói, không phải hoàn thành.
 * Chỉ dùng sự kiện Shopee mới nhất để tránh nhận lại sự kiện hoàn thành cũ.
 */
const checkIsCompleted = (payload, knownSource = '') => {
  const statusName = (payload.status_name || '').toLowerCase();

  if (knownSource === 'shopee' || isShopeePancakeOrder(payload)) {
    return isPancakeOrderSettled(payload);
  }
  if (Number(payload.status) === 16) return true;

  // 2. status_name keywords (dùng cho các nguồn khác: Facebook, offline, TikTok...)
  if (
    statusName.includes('đã thu tiền') ||
    statusName.includes('hoàn thành') ||
    statusName.includes('đã đối soát') ||
    statusName.includes('thanh toán đã chuyển') ||
    statusName.includes('đã thanh toán') ||
    statusName === 'received_money' ||
    statusName === 'completed' ||
    statusName === 'done' ||
    statusName === 'paid'
  ) return true;

  return false;
};

const initialShopeeReconciliation = payload => ({
  provider: 'pancake',
  status_code: null,
  status_name: 'Chờ Shopee thanh toán',
  shopee_status: pancakeShopeeStatus(payload),
  settlement_state: 'pending',
  amount: pancakeOrderAmount(payload),
  source_updated_at: null,
  synced_at: new Date(),
});

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

const comparableItems = items => (items || []).map(item => ({
  product_id: String(item.product_id?._id || item.product_id || ''),
  productId: String(item.productId || ''),
  product_name: String(item.product_name || ''),
  product_image: item.product_image || null,
  sku_id: item.sku_id || null,
  sku_label: String(item.sku_label || ''),
  unit_price: Number(item.unit_price || 0),
  unit_cost: Number(item.unit_cost || 0),
  quantity: Number(item.quantity || 0),
}));

const adjustInventoryForPancakeItems = async (oldItems, newItems, oldShippingMethod, newShippingMethod, isSeeding = false) => {
  const oldValidItems = (oldItems || []).filter(item => item.product_id);
  const newValidItems = (newItems || []).filter(item => item.product_id);
  const options = { includeProductMaterials: !isSeeding };
  const oldUsage = await buildMaterialDeductions(oldValidItems, oldShippingMethod, null, options);
  const newUsage = await buildMaterialDeductions(newValidItems, newShippingMethod, null, options);
  const materialIds = new Set([...oldUsage.deductions.keys(), ...newUsage.deductions.keys()]);

  for (const materialId of materialIds) {
    const oldQuantity = Number(oldUsage.deductions.get(materialId) || 0);
    const newQuantity = Number(newUsage.deductions.get(materialId) || 0);
    const stockChange = Number((oldQuantity - newQuantity).toFixed(4));
    if (!stockChange) continue;
    const material = await Material.findById(materialId);
    if (!material) continue;
    const stock = Number((Number(material.stock || 0) + stockChange).toFixed(4));
    const actualStock = Number((Number(material.actualStock || 0) + stockChange).toFixed(4));
    const status = actualStock <= 0 ? 'out_of_stock' : actualStock <= material.minStock ? 'low_stock' : 'in_stock';
    await Material.findByIdAndUpdate(materialId, { stock, actualStock, status });
  }

  return Number(newUsage.packagingCost || 0);
};

const syncPancakeOrderContent = async (order, payload) => {
  let changed = applyPancakeCustomerDetails(order, payload);
  const activeInventory = !['returned', 'cancelled'].includes(order.status)
    && !['returning', 'returned', 'failed', 'cancelled'].includes(order.delivery_status);

  if (Array.isArray(payload.items)) {
    const nextItems = await mapPancakeOrderItems(payload.items);
    const nextShippingMethod = inferPancakeShippingMethod(payload);
    const itemsChanged = JSON.stringify(comparableItems(order.items)) !== JSON.stringify(comparableItems(nextItems));
    const shippingChanged = order.shippingMethod !== nextShippingMethod;
    if (itemsChanged || shippingChanged) {
      if (activeInventory) {
        order.packaging_cost = await adjustInventoryForPancakeItems(
          order.items,
          nextItems,
          order.shippingMethod,
          nextShippingMethod,
          order.is_seeding,
        );
      }
      order.items = nextItems;
      order.shippingMethod = nextShippingMethod;
      changed = true;
    }
  }

  const stringFields = {
    note: hasOwn(payload, 'note') ? String(payload.note || '') : undefined,
    tracking_url: hasOwn(payload, 'tracking_link') ? String(payload.tracking_link || '') : undefined,
  };
  for (const [key, value] of Object.entries(stringFields)) {
    if (value !== undefined && order[key] !== value) {
      order[key] = value;
      changed = true;
    }
  }

  const numericFields = {
    shipping_fee: hasOwn(payload, 'shipping_fee') ? Number(payload.shipping_fee || 0) : undefined,
    discount_amount: hasOwn(payload, 'total_discount') ? Number(payload.total_discount || 0) : undefined,
  };
  for (const [key, value] of Object.entries(numericFields)) {
    if (value !== undefined && Number.isFinite(value) && Number(order[key] || 0) !== value) {
      order[key] = value;
      changed = true;
    }
  }

  if (hasOwn(payload, 'cod')) {
    const paymentMethod = Number(payload.cod || 0) > 0 ? 'cash' : 'transfer';
    if (order.payment_method !== paymentMethod) {
      order.payment_method = paymentMethod;
      changed = true;
    }
  }

  const amountFields = [
    'buyer_total_amount', 'total_price_after_sub_discount', 'total_price', 'total_discount',
    'fee_marketplace', 'cash', 'transfer_money', 'charged_by_card', 'money_to_collect', 'cod',
  ];
  if (amountFields.some(key => hasOwn(payload, key))) {
    const amount = pancakeOrderAmount(payload);
    if (Number(order.total_price || 0) !== amount) {
      order.total_price = amount;
      changed = true;
    }
    if (order.source === 'shopee' && order.marketplace_reconciliation?.provider !== 'shopee_manual') {
      order.marketplace_reconciliation = {
        ...(order.marketplace_reconciliation?.toObject?.() || order.marketplace_reconciliation || initialShopeeReconciliation(payload)),
        status_code: Number.isFinite(Number(payload.status)) ? Number(payload.status) : order.marketplace_reconciliation?.status_code,
        status_name: String(payload.status_name || order.marketplace_reconciliation?.status_name || 'Chờ Shopee thanh toán'),
        shopee_status: pancakeShopeeStatus(payload) || order.marketplace_reconciliation?.shopee_status || '',
        amount,
        synced_at: new Date(),
      };
      changed = true;
    }
  }

  if (payload.display_id && order.orderId !== String(payload.display_id)) {
    order.orderId = String(payload.display_id);
    changed = true;
  }

  return changed;
};


exports.handlePancakeWebhook = async (req, res, next) => {
  try {
    const payload = req.body;
    console.log('\n=== PANCAKE WEBHOOK RECEIVED ===');
    console.log(`Processing Order ID: ${payload.id}, Event: ${payload.event_type}`);
    console.log(`[DEBUG] status_code=${payload.status}, status_name="${payload.status_name}", partner_status="${payload.partner?.partner_status}"`);
    console.log(`[DEBUG] display_id=${payload.display_id}`);

    // Validate payload
    if (!payload.id) {
      return res.status(200).json({ success: true, message: 'Ignored: Invalid payload structure' });
    }

    // Check if order already exists in our database
    const existingOrder = await Order.findOne({ pancake_order_id: payload.id });
    const pancakeStatus = classifyPancakeStatus(payload);
    const isReturning = pancakeStatus === 'returning';
    const isReturned = pancakeStatus === 'returned';
    const isCancelled = pancakeStatus === 'cancelled' || pancakeStatus === 'removed';
    if (existingOrder) {
      const shopeeVerifiedSettlement = existingOrder.marketplace_reconciliation?.provider === 'shopee_manual'
        && existingOrder.marketplace_reconciliation?.settlement_state === 'settled';
      // Every webhook may carry edits made in Pancake. Only fields present in the
      // payload are applied; full item payloads also reconcile the inventory delta.
      const previousOrderAmount = Number(existingOrder.total_price || 0);
      const contentChanged = await syncPancakeOrderContent(existingOrder, payload);
      if (contentChanged) {
        if (existingOrder.status === 'completed'
          && existingOrder.source !== 'shopee'
          && previousOrderAmount !== Number(existingOrder.total_price || 0)) {
          await syncCompletedOrderRevenue(existingOrder, existingOrder.total_price);
        }
        await existingOrder.save();
      }
      if (shopeeVerifiedSettlement) {
        return res.status(200).json({ success: true, message: contentChanged
          ? 'Order details updated; verified Shopee settlement preserved'
          : 'Ignored stale Pancake state for Shopee-verified settlement' });
      }
      // Replayed or stale events must not delete a returned order or refund it twice.
      if (existingOrder.status === 'returned') {
        return res.status(200).json({ success: true, message: 'Order already returned' });
      }

      if (isReturning) {
        if (existingOrder.status === 'cancelled') {
          return res.status(200).json({ success: true, message: 'Cancelled order cannot enter return flow' });
        }
        await orderController.markOrderReturning(existingOrder._id);
        return res.status(200).json({ success: true, message: 'Order marked as returning' });
      }

      if (isReturned) {
        console.log(`Order ${payload.id} is returned on Pancake. Marking as returned...`);
        if (existingOrder.status === 'cancelled') {
          return res.status(200).json({ success: true, message: 'Cancelled order was already refunded' });
        }
        await orderController.processReturnOrder(existingOrder._id, null);
        return res.status(200).json({ success: true, message: 'Order marked as returned' });
      }

      // Pancake có thể gửi lại sự kiện cũ sau khi đơn đã bắt đầu chuyển hoàn.
      // Không cho sự kiện đó ghi nhận lại doanh thu hoặc hạ trạng thái hoàn.
      if (existingOrder.delivery_status === 'returning') {
        return res.status(200).json({ success: true, message: 'Ignored stale event while order is returning' });
      }

      if (existingOrder.status === 'cancelled') {
        return res.status(200).json({ success: true, message: 'Order already cancelled' });
      }
      
      if (isCancelled) {
        console.log(`Order ${payload.id} is cancelled on Pancake. Keeping order and refunding materials...`);
        const order = existingOrder;
        
        if (order) {
          await FundTransaction.deleteMany({ order_id: order._id });
          
          if (order.status !== 'returned') {
            const { deductions: refunds } = await buildMaterialDeductions(
              order.items,
              order.shippingMethod,
              null,
              { includeProductMaterials: order.is_seeding !== true },
            );
            const updatePromises = [];
            for (const [materialId, refundQty] of refunds.entries()) {
              updatePromises.push(
                (async () => {
                  const mat = await Material.findById(materialId);
                  if (!mat) return;
                  const newStock = Number((mat.stock + refundQty).toFixed(4));
                  const newActual = Number((mat.actualStock + refundQty).toFixed(4));
                  const calcStatus = (actual, min) => (actual <= 0 ? 'out_of_stock' : actual <= min ? 'low_stock' : 'in_stock');
                  await Material.findByIdAndUpdate(materialId, {
                    stock: newStock,
                    actualStock: newActual,
                    status: calcStatus(newActual, mat.minStock),
                  });
                })()
              );
            }
            await Promise.all(updatePromises);
          }
        }
        order.status = 'cancelled';
        order.cancelled_at = new Date();
        order.cancelled_reason = pancakeStatus === 'removed' ? 'Đã xoá trên Pancake' : 'Đã huỷ trên Pancake';
        await order.save();
        return res.status(200).json({ success: true, message: 'Order marked as cancelled and materials refunded' });
      }

      let updated = contentChanged;

      if (existingOrder.source === 'shopee' && isPancakeOrderSettled(payload)) {
        const amount = hasPancakeOrderAmount(payload)
          ? pancakeOrderAmount(payload)
          : Number(existingOrder.marketplace_reconciliation?.amount ?? existingOrder.total_price ?? 0);
        const settled = await settleShopeeOrder(existingOrder, {
          amount,
          provider: 'pancake',
          statusName: pancakeShopeeStatus(payload) === 'COMPLETED'
            ? 'Shopee đã thanh toán (COMPLETED)'
            : String(payload.status_name || 'Đã đối soát trên Pancake'),
          settledAt: pancakePaidAt(payload) || (payload.updated_at ? new Date(payload.updated_at) : new Date()),
        });
        updated = settled || updated;
      }

      // Check if order became completed from pending
      const isCompleted = checkIsCompleted(payload, existingOrder.source);
      if (isCompleted && existingOrder.status === 'pending') {
        console.log(`Order ${payload.id} is now completed. Marking as completed...`);
        existingOrder.status = 'completed';
        updated = true;

        // Calculate new amount for transaction log
        // Với đơn marketplace (Shopee, TikTok,...): "Tiền cần thu" = (Tổng - Giảm giá) - Phí sàn
        // Với đơn trực tiếp (Facebook, offline): dùng cash/transfer/cod
        const newOrderAmount = pancakeOrderAmount(payload);
        const revenueAmount = newOrderAmount > 0 ? newOrderAmount : existingOrder.total_price;

        await syncCompletedOrderRevenue(existingOrder, revenueAmount);
      }
      // NOTE: Không tự động hạ cấp đơn từ 'completed' xuống 'pending'
      // vì Pancake có thể gửi webhook nhiều lần với trạng thái khác nhau (ghi chú, địa chỉ, ...)
      // Đơn đã được xác nhận "đã thu tiền" sẽ chỉ thay đổi khi bị "hoàn" chính thức

      // Check if total_price changed
      // Với đơn marketplace (Shopee, TikTok,...): "Tiền cần thu" = (Tổng - Giảm giá) - Phí sàn
      const newOrderAmount = pancakeOrderAmount(payload);

      if (existingOrder.source !== 'shopee' && newOrderAmount > 0 && existingOrder.total_price !== newOrderAmount) {
        console.log(`Order ${payload.id} amount changed from ${existingOrder.total_price} to ${newOrderAmount}. Updating...`);
        existingOrder.total_price = newOrderAmount;
        updated = true;

        // Cập nhật lại số tiền trong FundTransaction nếu đơn đã ghi nhận doanh thu
        if (existingOrder.status === 'completed') {
          await syncCompletedOrderRevenue(existingOrder, newOrderAmount);
        }
      }

      // Customer/recipient details were synchronized before terminal-state guards.
      
      if (payload.note !== undefined && existingOrder.note !== payload.note) {
        existingOrder.note = payload.note;
        updated = true;
      }

      // If unit_cost is 0 for any item, we should try to recalculate it
      const hasZeroCost = existingOrder.items.some(i => !i.unit_cost || i.unit_cost === 0);
      if (hasZeroCost) {
        const allProducts = await Product.find({ product_type: { $nin: ['sub_formula', 'custom'] } }).populate('base_ingredients.ingredient_id').populate('skus.extra_ingredients.ingredient_id').populate('skus.resolved_extra_ingredients.ingredient_id');
        for (let item of existingOrder.items) {
          if (!item.unit_cost || item.unit_cost === 0) {
            let matchedProduct = allProducts.find(p => p._id.toString() === item.product_id?.toString());
            if (matchedProduct) {
              let base_cost = 0;
              const baseIngredients = matchedProduct.resolved_base_ingredients?.length ? matchedProduct.resolved_base_ingredients : matchedProduct.base_ingredients;
              if (baseIngredients) {
                baseIngredients.forEach(bi => {
                  if (bi.suspended !== true && bi.ingredient_id && bi.ingredient_id.price) {
                    base_cost += bi.ingredient_id.price * bi.quantity;
                  }
                });
              }
              const matchedSku = item.sku_id && matchedProduct.skus
                ? matchedProduct.skus.find(s => s.id === item.sku_id)
                : null;
              let unit_cost = skuUsesBaseFormula(matchedSku) ? base_cost : 0;
              if (item.sku_id && matchedProduct.skus) {
                if (matchedSku) {
                  let extra_cost = 0;
                  skuIngredients(matchedSku).forEach(ei => {
                    if (ei.suspended !== true && ei.ingredient_id && ei.ingredient_id.price) {
                      extra_cost += ei.ingredient_id.price * ei.quantity;
                    }
                  });
                  unit_cost += extra_cost;
                }
              }
              if (unit_cost > 0) {
                item.unit_cost = unit_cost;
                updated = true;
              }
            }
          }
        }
      }

      if (updated) {
        await existingOrder.save();
        return res.status(200).json({ success: true, message: 'Order updated' });
      }

      console.log(`Order ${payload.id} already exists. Skipping creation.`);
      return res.status(200).json({ success: true, message: 'Order already exists' });
    }

    if (isCancelled || isReturning) {
      return res.status(200).json({ success: true, message: 'Ignored: Terminal order not in DB' });
    }
    if (!payload.customer || !Array.isArray(payload.items)) {
      return res.status(200).json({ success: true, message: 'Ignored: Full order payload required for creation' });
    }

    const allProducts = await Product.find({ product_type: { $nin: ['sub_formula', 'custom'] } }).populate('base_ingredients.ingredient_id').populate('skus.extra_ingredients.ingredient_id').populate('skus.resolved_extra_ingredients.ingredient_id');
    const orderItems = [];

    // Map Pancake items to our Products
    for (const item of payload.items) {
      const shopeeName = item.variation_info?.name || 'Sản phẩm không rõ';
      const shopeeSku = item.variation_info?.detail || '';
      const shopeeSkuCode = item.variation_info?.sku || item.sku || item.product_id || item.barcode || '';

      let matchedProduct = null;
      let matchedSkuId = null;

      const namePrefix = shopeeName.includes('-') ? shopeeName.split('-')[0].trim().toUpperCase() : '';

      const findExactMatch = (codeToMatch) => {
        if (!codeToMatch) return false;
        const code = String(codeToMatch).toUpperCase();
        
        // Ưu tiên tìm chính xác theo SKU ID trước
        for (const p of allProducts) {
          if (p.skus && p.skus.length > 0) {
            const foundSku = p.skus.find(s => s.id && s.id.toUpperCase() === code);
            if (foundSku) {
              matchedProduct = p;
              matchedSkuId = foundSku.id;
              return true;
            }
          }
        }
        
        // Nếu không có SKU nào khớp, tìm theo Product ID
        for (const p of allProducts) {
          if (p.productId && p.productId.toUpperCase() === code) {
            matchedProduct = p;
            return true;
          }
        }
        return false;
      };

      // 1. Try to match EXACTLY by SKU Code from payload fields
      findExactMatch(shopeeSkuCode);

      // 2. Try to match EXACTLY by prefix extracted from name (e.g., "SS - Nến Thơm...")
      if (!matchedProduct && !matchedSkuId && namePrefix) {
        findExactMatch(namePrefix);
      }

      // 3. Find Product by Name (nếu các bước trên vẫn chưa tìm được)
      if (!matchedProduct) {
        const shopeeFullTextLower = (shopeeName + ' ' + shopeeSku).toLowerCase();
        for (const p of allProducts) {
          if (shopeeFullTextLower.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(shopeeName.toLowerCase())) {
            matchedProduct = p;
            break;
          }
        }
      }

      // 3. Find SKU within Product
      if (matchedProduct && !matchedSkuId && matchedProduct.skus && matchedProduct.skus.length > 0) {
        const variationDetailUpper = shopeeSku.toUpperCase();
        const variationDetailLower = shopeeSku.toLowerCase();
        
        // 3a. Exact match on sku id in variation detail (using word boundary)
        const sortedProductSkus = [...matchedProduct.skus].sort((a, b) => (b.id?.length || 0) - (a.id?.length || 0));
        for (const s of sortedProductSkus) {
          if (s.id) {
            const regex = new RegExp(`\\b${s.id.toUpperCase()}\\b`);
            if (regex.test(variationDetailUpper)) {
              matchedSkuId = s.id;
              break;
            }
          }
        }
        
        // 3b. Best match on labels
        if (!matchedSkuId) {
          let bestSku = null;
          let maxScore = 0;
          
          for (const s of matchedProduct.skus) {
            let score = 0;
            if (s.combination) {
              for (const optId of s.combination) {
                for (const vg of (matchedProduct.variant_groups || [])) {
                  const opt = (vg.options || []).find(o => o.id === optId);
                  if (opt && opt.label) {
                    const lblLower = opt.label.toLowerCase();
                    // Full match gets 2 points
                    if (variationDetailLower.includes(lblLower)) {
                      score += 2;
                    } else {
                      // Partial match (e.g. "túi" or "thiệp" in "kèm túi và thiệp")
                      const words = lblLower.split(/[\s,]+/);
                      for (const w of words) {
                        if (w.length > 2 && variationDetailLower.includes(w)) {
                          score += 1;
                        }
                      }
                    }
                  }
                }
              }
            }
            if (score > maxScore) {
              maxScore = score;
              bestSku = s.id;
            }
          }
          if (bestSku) {
            matchedSkuId = bestSku;
          }
        }
      }

      let unit_cost = 0;
      if (matchedProduct) {
        let base_cost = 0;
        const baseIngredients = matchedProduct.resolved_base_ingredients?.length ? matchedProduct.resolved_base_ingredients : matchedProduct.base_ingredients;
        if (baseIngredients) {
          baseIngredients.forEach(item => {
            if (item.suspended !== true && item.ingredient_id && item.ingredient_id.price) {
              base_cost += item.ingredient_id.price * item.quantity;
            }
          });
        }
        
        const matchedSku = matchedSkuId && matchedProduct.skus
          ? matchedProduct.skus.find(s => s.id === matchedSkuId)
          : null;
        unit_cost = skuUsesBaseFormula(matchedSku) ? base_cost : 0;
        
        if (matchedSkuId && matchedProduct.skus) {
          if (matchedSku) {
            let extra_cost = 0;
            skuIngredients(matchedSku).forEach(item => {
              if (item.suspended !== true && item.ingredient_id && item.ingredient_id.price) {
                extra_cost += item.ingredient_id.price * item.quantity;
              }
            });
            unit_cost += extra_cost;
          }
        }
      }

      // Construct real SKU label from our database if matched
      let realSkuLabel = shopeeSku;
      if (matchedProduct && matchedSkuId) {
        const skuObj = (matchedProduct.skus || []).find(s => s.id === matchedSkuId);
        if (skuObj && skuObj.combination) {
          const labels = skuObj.combination.map(optId => {
            for (const vg of (matchedProduct.variant_groups || [])) {
              const opt = (vg.options || []).find(o => o.id === optId);
              if (opt && opt.label) return opt.label;
            }
            return optId;
          });
          realSkuLabel = labels.join(' - ');
        }
      }

      const matchedSku = matchedProduct?.skus?.find(s => s.id === matchedSkuId);
      orderItems.push({
        product_id: matchedProduct ? matchedProduct._id : null,
        productId: matchedProduct ? matchedProduct.productId : 'UNKNOWN_SHOPEE',
        product_name: matchedProduct ? matchedProduct.name : shopeeName,
        product_image: matchedSku?.image || matchedProduct?.image || null,
        sku_id: matchedSkuId, // Use the matched SKU ID if found
        sku_label: realSkuLabel, // Use our app's label instead of Pancake's
        unit_price: item.variation_info?.retail_price || 0,
        unit_cost: unit_cost,
        quantity: item.quantity || 1
      });
    }

    // We only deduct materials for items that we successfully mapped to a Product in our DB
    const validItems = orderItems.filter(i => i.product_id);
    let logisticsCost = 0;

    // Determine shipping method (Hỏa tốc vs Thường)
    const payloadStr = JSON.stringify(payload).toLowerCase();
    const isExpress = payloadStr.includes('hỏa tốc') || payloadStr.includes('instant') || payloadStr.includes('grabexpress') || payloadStr.includes('ahamove');
    const shippingMethod = isExpress ? 'express' : 'standard';

    // A returned order received for the first time is imported for history only.
    // In particular, recreating a previously deleted order must not move stock again.
    if (!isReturned && validItems.length > 0) {
      const { deductions, packagingCost } = await buildMaterialDeductions(validItems, shippingMethod);
      logisticsCost = packagingCost || 0;

      for (const [matId, qtyToDeduct] of deductions.entries()) {
        const mat = await Material.findById(matId);
        if (mat) {
          const newActual = Number((mat.actualStock - qtyToDeduct).toFixed(4));
          const newStock = Number((mat.stock - qtyToDeduct).toFixed(4));
          const calcStatus = (actual, min) => (actual <= 0 ? 'out_of_stock' : actual <= min ? 'low_stock' : 'in_stock');
          await Material.findByIdAndUpdate(matId, {
            actualStock: newActual,
            stock: newStock,
            status: calcStatus(newActual, mat.minStock),
          });
        }
      }
    } else {
      console.log('No valid products matched. Material deduction skipped for this order.');
    }

    // Calculate the final actual amount received/to be collected
    // Với đơn marketplace (Shopee, TikTok,...): "Tiền cần thu" = (Tổng - Giảm giá) - Phí sàn → khớp Pancake
    // Với đơn trực tiếp (Facebook, offline): dùng cash/transfer/cod
    const orderAmount = pancakeOrderAmount(payload);

    // Determine order date
    // Pancake uses inserted_at or created_at for the order. Sometimes they are at the root level.
    // Pancake sends UTC time like "2026-08-02 23:35:00" without 'Z', which Node parses as Local Time by mistake.
    let rawDate = payload.inserted_at || payload.created_at || payload.order_date || payload.updated_at;
    if (typeof rawDate === 'string' && !rawDate.endsWith('Z')) {
      // Replace space with T and append Z to force UTC parsing
      rawDate = rawDate.replace(' ', 'T');
      if (!rawDate.includes('T')) rawDate += 'T00:00:00';
      rawDate += 'Z';
    }
    const orderedAt = rawDate ? new Date(rawDate) : new Date();


    // Determine order source
    let orderSource = 'khác';
    if (payloadStr.includes('shopee') || (payload.customer?.order_sources?.includes('-3'))) {
      orderSource = 'shopee';
    } else if (payloadStr.includes('tiktok')) {
      orderSource = 'tiktok';
    } else if (payloadStr.includes('facebook') || payloadStr.includes('fb')) {
      orderSource = 'facebook';
    } else if (payloadStr.includes('instagram')) {
      orderSource = 'instagram';
    } else if (payloadStr.includes('website') || payloadStr.includes('web')) {
      orderSource = 'website';
    }

    const isCompleted = checkIsCompleted(payload, orderSource);
      // checkIsCompleted kiểm tra:
      // - status=16 (Collected money)
      // - status_name chứa từ khoá hoàn thành
      // - histories[].shopee_status.new = 'COMPLETED' (dành cho đơn Shopee)
    const initialStatus = isReturned ? 'returned' : isCompleted ? 'completed' : 'pending';

    const order = new Order({
      orderId: payload.display_id || payload.id || generateOrderId(),
      pancake_order_id: payload.id,
      pancake_system_id: payload.system_id || null,
      marketplace_reconciliation: orderSource === 'shopee' && !isReturned
        ? initialShopeeReconciliation(payload)
        : undefined,
      items: orderItems,
      total_price: orderAmount || 0,
      source: orderSource,
      pos_mode: 'online',
      customer_name: payload.customer.name || '',
      customer_phone: payload.customer.phone_numbers ? payload.customer.phone_numbers[0] : '',
      customer_address: payload.customer.shipping_address ? payload.customer.shipping_address.full_address : '',
      payment_method: payload.cod > 0 ? 'cash' : 'transfer',
      shippingMethod: shippingMethod,
      packaging_cost: logisticsCost,
      note: payload.note || '',
      status: initialStatus,
      delivery_status: isReturned ? 'returned' : isReturning ? 'returning' : 'pending',
      returned_at: isReturned ? new Date() : null,
      ordered_at: orderedAt,
    });

    applyPancakeCustomerDetails(order, payload);
    await order.save();
    if (order.status === 'completed') {
      if (order.source === 'shopee') {
        await settleShopeeOrder(order, {
          amount: order.total_price,
          provider: 'pancake',
          statusName: pancakeShopeeStatus(payload) === 'COMPLETED'
            ? 'Shopee đã thanh toán (COMPLETED)'
            : String(payload.status_name || 'Đã đối soát trên Pancake'),
          settledAt: pancakePaidAt(payload) || (payload.updated_at ? new Date(payload.updated_at) : new Date()),
        });
      } else {
        await syncCompletedOrderRevenue(order, order.total_price);
        await order.save();
      }
    }
    console.log(`Successfully saved Pancake order as: ${order.orderId}`);

    // Trigger auto confirm imports
    const { triggerAutoConfirmImports } = require('../utils/inventoryHelpers');
    if (!isReturned) triggerAutoConfirmImports().catch(console.error);

    res.status(200).json({ success: true, message: 'Order processed successfully' });
  } catch (error) {
    console.error('Error handling Pancake webhook:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};
