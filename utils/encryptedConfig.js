const crypto = require('crypto');

const encryptionKey = () => {
  const secret = String(process.env.PANCAKE_CONFIG_ENCRYPTION_KEY || process.env.JWT_SECRET || '').trim();
  if (!secret) {
    const error = new Error('Server cần JWT_SECRET hoặc PANCAKE_CONFIG_ENCRYPTION_KEY để lưu API key an toàn.');
    error.statusCode = 503;
    throw error;
  }
  return crypto.createHash('sha256').update(secret).digest();
};

const encryptConfigSecret = value => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  };
};

const decryptConfigSecret = payload => {
  if (!payload?.iv || !payload?.tag || !payload?.data) return '';
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(payload.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
};

module.exports = { decryptConfigSecret, encryptConfigSecret };
