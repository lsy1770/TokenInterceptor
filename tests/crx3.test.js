'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  encodeVarint,
  decodeVarint,
  computeExtensionId,
  loadOrCreatePrivateKey,
  packCrx3,
  verifyCrx3,
} = require('../scripts/crx3');

// 构造最小合法 ZIP buffer（含一个 manifest.json 条目）
function buildMinimalZip() {
  const name = Buffer.from('manifest.json', 'utf8');
  const data = Buffer.from('{"manifest_version":3,"name":"Test","version":"1.0.0"}', 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);

  const centralDir = Buffer.concat([central, name]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(local.length + name.length + data.length, 16);

  return Buffer.concat([local, name, data, centralDir, eocd]);
}

// 1) Varint 编解码往返校验（含 field 10000 的 tag 80002）
for (const value of [0, 1, 10, 18, 127, 128, 16384, 80002, 0x0fffffff]) {
  const encoded = encodeVarint(value);
  const decoded = decodeVarint(encoded, 0);
  assert.equal(decoded.value, value);
  assert.equal(decoded.nextOffset, encoded.length);
}
assert.deepEqual([...encodeVarint((10000 << 3) | 2)], [0x82, 0xf1, 0x04]);

// 2) 私钥生成、复用与稳定 Extension ID
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crx3-test-'));
try {
  const keyPath = path.join(tmpDir, 'ext.pem');
  const firstKey = loadOrCreatePrivateKey(keyPath);
  assert.equal(firstKey.created, true);
  assert.ok(fs.existsSync(keyPath));

  const secondKey = loadOrCreatePrivateKey(keyPath);
  assert.equal(secondKey.created, false);
  assert.equal(secondKey.privateKeyPem, firstKey.privateKeyPem);

  // 3) 打包并验签 CRX3
  const zip = buildMinimalZip();
  const packed = packCrx3(zip, firstKey.privateKeyPem);
  assert.equal(packed.buffer.subarray(0, 4).toString('ascii'), 'Cr24');
  assert.equal(packed.buffer.readUInt32LE(4), 3);
  assert.match(packed.extensionId, /^[a-p]{32}$/);

  const verified = verifyCrx3(packed.buffer);
  assert.equal(verified.ok, true);
  assert.equal(verified.version, 3);
  assert.equal(verified.extensionId, packed.extensionId);
  assert.equal(verified.zipSize, zip.length);

  // 同一私钥重复打包必须得到相同 Extension ID
  const packedAgain = packCrx3(zip, secondKey.privateKeyPem);
  assert.equal(packedAgain.extensionId, packed.extensionId);

  // 4) 篡改 ZIP payload 必须导致验签失败
  const tampered = Buffer.from(packed.buffer);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => verifyCrx3(tampered), /signature verification failed|EOCD/);

  // 5) 非法 magic 必须报错
  const badMagic = Buffer.from(packed.buffer);
  badMagic[0] = 0x00;
  assert.throws(() => verifyCrx3(badMagic), /Invalid CRX magic/);

  // 6) computeExtensionId 与 Chrome 算法一致（SHA-256 前 16 字节转 a-p）
  const pubDer = crypto.createPublicKey(firstKey.privateKeyPem).export({ type: 'spki', format: 'der' });
  const expectedHex = crypto.createHash('sha256').update(pubDer).digest('hex').slice(0, 32);
  const expectedId = [...expectedHex].map(ch => String.fromCharCode(97 + parseInt(ch, 16))).join('');
  assert.equal(computeExtensionId(pubDer).extensionId, expectedId);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('crx3 tests passed');
