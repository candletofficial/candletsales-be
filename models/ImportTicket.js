const mongoose = require('mongoose');

const importTicketSchema = new mongoose.Schema({
  code: { type: String, unique: true },
  items: [{
    material_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Material', required: true },
    quantity: { type: Number, required: true, min: 0 },
    unit_price: { type: Number, required: true, min: 0 },
    total_price: { type: Number, required: true, min: 0 }
  }],
  total_amount: { type: Number, required: true, min: 0 },
  imported_by: {
    type: String,
    required: true,
    default: 'Admin'
  },
  status: { type: String, enum: ['pending', 'completed'], default: 'pending' },
  payment_status: { type: String, enum: ['unsettled', 'reserved', 'settled'], default: 'unsettled' },
  settlement_mode: { type: String, enum: ['advance', 'settle_now', 'draft_settlement'], default: 'advance' },
  reserved_amount: { type: Number, default: 0, min: 0 },
  reserved_at: { type: Date },
  note: { type: String, default: '' },
  completed_at: { type: Date }
}, { timestamps: true });

module.exports = mongoose.model('ImportTicket', importTicketSchema);
