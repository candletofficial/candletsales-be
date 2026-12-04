const Product = require('../models/Product');
const { skuIngredients, skuUsesBaseFormula } = require('./productIngredients');

const productQuery = () => Product.find({ product_type: { $nin: ['sub_formula', 'custom'] } })
  .populate('base_ingredients.ingredient_id')
  .populate('skus.extra_ingredients.ingredient_id')
  .populate('skus.resolved_extra_ingredients.ingredient_id');

const itemUnitPrice = item => {
  const values = [
    item?.variation_info?.retail_price,
    item?.variation_info?.exact_price,
    item?.unit_price,
    item?.price,
  ];
  const value = values.find(candidate => candidate !== undefined && candidate !== null && candidate !== '');
  return Number(value) || 0;
};

const itemQuantity = item => Math.max(1, Number(item?.quantity) || 1);

const calculateUnitCost = (product, skuId) => {
  if (!product) return 0;
  const baseIngredients = product.resolved_base_ingredients?.length
    ? product.resolved_base_ingredients
    : product.base_ingredients;
  const baseCost = (baseIngredients || []).reduce((total, ingredient) => (
    ingredient.suspended !== true && ingredient.ingredient_id?.price
      ? total + Number(ingredient.ingredient_id.price) * Number(ingredient.quantity || 0)
      : total
  ), 0);
  const sku = skuId ? (product.skus || []).find(row => row.id === skuId) : null;
  const extraCost = (sku ? skuIngredients(sku) : []).reduce((total, ingredient) => (
    ingredient.suspended !== true && ingredient.ingredient_id?.price
      ? total + Number(ingredient.ingredient_id.price) * Number(ingredient.quantity || 0)
      : total
  ), 0);
  return (skuUsesBaseFormula(sku) ? baseCost : 0) + extraCost;
};

const matchProductAndSku = (item, products) => {
  const info = item?.variation_info || {};
  const name = String(info.name || item?.name || 'Sản phẩm không rõ').trim();
  const detail = String(info.detail || '').trim();
  const suppliedCode = info.sku || item?.sku || item?.product_id || item?.barcode || '';
  const prefix = name.includes('-') ? name.split('-')[0].trim() : '';
  let product = null;
  let skuId = null;

  const exact = candidate => {
    const code = String(candidate || '').trim().toUpperCase();
    if (!code) return false;
    for (const row of products) {
      const sku = (row.skus || []).find(value => String(value.id || '').toUpperCase() === code);
      if (sku) {
        product = row;
        skuId = sku.id;
        return true;
      }
    }
    product = products.find(row => String(row.productId || '').toUpperCase() === code) || null;
    return Boolean(product);
  };

  exact(suppliedCode);
  if (!product) exact(prefix);
  if (!product) {
    const haystack = `${name} ${detail}`.toLowerCase();
    product = products.find(row => {
      const productName = String(row.name || '').toLowerCase();
      return productName && (haystack.includes(productName) || productName.includes(name.toLowerCase()));
    }) || null;
  }

  if (product && !skuId && product.skus?.length) {
    const detailUpper = detail.toUpperCase();
    skuId = [...product.skus]
      .sort((a, b) => String(b.id || '').length - String(a.id || '').length)
      .find(row => row.id && detailUpper.includes(String(row.id).toUpperCase()))?.id || null;
  }

  if (product && !skuId && product.skus?.length) {
    const detailLower = detail.toLowerCase();
    let best = { score: 0, id: null };
    for (const sku of product.skus) {
      let score = 0;
      for (const optionId of (sku.combination || [])) {
        for (const group of (product.variant_groups || [])) {
          const label = String((group.options || []).find(option => option.id === optionId)?.label || '').toLowerCase();
          if (!label) continue;
          if (detailLower.includes(label)) score += 2;
          else score += label.split(/[\s,]+/).filter(word => word.length > 2 && detailLower.includes(word)).length;
        }
      }
      if (score > best.score) best = { score, id: sku.id };
    }
    skuId = best.id;
  }

  return { product, skuId, name, detail };
};

const skuLabel = (product, skuId, fallback) => {
  const sku = product?.skus?.find(row => row.id === skuId);
  if (!sku?.combination?.length) return fallback;
  return sku.combination.map(optionId => {
    for (const group of (product.variant_groups || [])) {
      const option = (group.options || []).find(row => row.id === optionId);
      if (option?.label) return option.label;
    }
    return optionId;
  }).join(' - ');
};

async function mapPancakeOrderItems(items) {
  const products = await productQuery();
  return (Array.isArray(items) ? items : []).map(item => {
    const { product, skuId, name, detail } = matchProductAndSku(item, products);
    const sku = product?.skus?.find(row => row.id === skuId);
    const remoteImage = item?.variation_info?.images?.[0] || null;
    return {
      product_id: product?._id || null,
      productId: product?.productId || 'UNKNOWN_SHOPEE',
      product_name: product?.name || name,
      product_image: sku?.image || product?.image || remoteImage,
      sku_id: skuId,
      sku_label: skuLabel(product, skuId, detail),
      unit_price: itemUnitPrice(item),
      unit_cost: calculateUnitCost(product, skuId),
      quantity: itemQuantity(item),
    };
  });
}

const inferPancakeShippingMethod = payload => {
  const value = JSON.stringify(payload || {}).toLowerCase();
  return value.includes('hỏa tốc') || value.includes('instant') || value.includes('grabexpress') || value.includes('ahamove')
    ? 'express'
    : 'standard';
};

module.exports = { mapPancakeOrderItems, inferPancakeShippingMethod };
