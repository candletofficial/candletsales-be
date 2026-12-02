const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decryptConfigSecret, encryptConfigSecret } = require('../utils/encryptedConfig');

test('encrypted config round-trips without storing the plaintext API key', () => {
  const previous = process.env.PANCAKE_CONFIG_ENCRYPTION_KEY;
  process.env.PANCAKE_CONFIG_ENCRYPTION_KEY = 'test-only-encryption-key';
  try {
    const plaintext = 'pos_user_example_secret';
    const encrypted = encryptConfigSecret(plaintext);
    assert.equal(decryptConfigSecret(encrypted), plaintext);
    assert.equal(JSON.stringify(encrypted).includes(plaintext), false);
    assert.equal(encrypted.version, 1);
  } finally {
    if (previous === undefined) delete process.env.PANCAKE_CONFIG_ENCRYPTION_KEY;
    else process.env.PANCAKE_CONFIG_ENCRYPTION_KEY = previous;
  }
});
