'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_VERSION = 3;
const SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\0', 'utf8');

function encodeVarint(value) {
  let n = value >>> 0;
  const bytes = [];
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

function decodeVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buffer.length) {
    const byte = buffer[pos++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: value >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) throw new Error('Protobuf varint overflow');
  }
  throw new Error('Unexpected EOF while reading protobuf varint');
}

function encodeBytesField(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const tag = ((fieldNumber << 3) | 2) >>> 0;
  return Buffer.concat([encodeVarint(tag), encodeVarint(buf.length), buf]);
}

function decodeProtobufFields(buffer) {
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tagInfo = decodeVarint(buffer, offset);
    offset = tagInfo.nextOffset;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;
    if (wireType === 0) {
      const valInfo = decodeVarint(buffer, offset);
      offset = valInfo.nextOffset;
      fields.push({ fieldNumber, wireType, value: valInfo.value });
    } else if (wireType === 2) {
      const lenInfo = decodeVarint(buffer, offset);
      offset = lenInfo.nextOffset;
      const end = offset + lenInfo.value;
      if (end > buffer.length) {
        throw new Error(`Protobuf field ${fieldNumber} exceeds buffer length`);
      }
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
  return fields;
}

function crxIdToExtensionId(crxId) {
  if (!Buffer.isBuffer(crxId) || crxId.length !== 16) {
    throw new Error('crx_id must be exactly 16 bytes');
  }
  const hex = crxId.toString('hex');
  let out = '';
  for (let i = 0; i < hex.length; i += 1) {
    out += String.fromCharCode(97 + parseInt(hex[i], 16));
  }
  return out;
}

function computeExtensionId(publicKeyDer) {
  const der = Buffer.isBuffer(publicKeyDer) ? publicKeyDer : Buffer.from(publicKeyDer);
  const digest = crypto.createHash('sha256').update(der).digest();
  const crxId = digest.subarray(0, 16);
  return {
    crxId,
    extensionId: crxIdToExtensionId(crxId),
  };
}

function buildSignedPayload(signedHeaderData, zipBuffer) {
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([
    SIGNED_DATA_PREFIX,
    headerLenBuf,
    signedHeaderData,
    zipBuffer,
  ]);
}

function loadOrCreatePrivateKey(keyPath) {
  if (fs.existsSync(keyPath)) {
    const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
    const keyObj = crypto.createPrivateKey(privateKeyPem);
    if (keyObj.asymmetricKeyType !== 'rsa') {
      throw new Error(`CRX3 signing key must be RSA, got ${keyObj.asymmetricKeyType}`);
    }
    return { privateKeyPem, created: false };
  }

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
  return { privateKeyPem: privateKey, created: true };
}

function packCrx3(zipBuffer, privateKeyPem) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22 || zipBuffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('packCrx3 requires a valid ZIP archive buffer');
  }
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const publicKey = crypto.createPublicKey(privateKey);
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });

  const { crxId, extensionId } = computeExtensionId(publicKeyDer);

  // SignedData { optional bytes crx_id = 1; }
  const signedHeaderData = encodeBytesField(1, crxId);
  const signingPayload = buildSignedPayload(signedHeaderData, zipBuffer);
  const signature = crypto.sign('sha256', signingPayload, privateKey);

  // AsymmetricKeyProof { optional bytes public_key = 1; optional bytes signature = 2; }
  const keyProof = Buffer.concat([
    encodeBytesField(1, publicKeyDer),
    encodeBytesField(2, signature),
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; optional bytes signed_header_data = 10000; }
  const crxFileHeader = Buffer.concat([
    encodeBytesField(2, keyProof),
    encodeBytesField(10000, signedHeaderData),
  ]);

  const prefix = Buffer.alloc(12);
  CRX3_MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(CRX3_VERSION, 4);
  prefix.writeUInt32LE(crxFileHeader.length, 8);

  return {
    buffer: Buffer.concat([prefix, crxFileHeader, zipBuffer]),
    extensionId,
    crxId,
    publicKeyDer,
    headerSize: crxFileHeader.length,
  };
}

function verifyCrx3(crxBuffer) {
  if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 16) {
    throw new Error('CRX3 buffer is too small');
  }
  if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) {
    throw new Error('Invalid CRX magic header (expected Cr24)');
  }
  const version = crxBuffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw new Error(`Unsupported CRX version: ${version} (expected 3)`);
  }
  const headerSize = crxBuffer.readUInt32LE(8);
  const zipOffset = 12 + headerSize;
  if (headerSize === 0 || zipOffset >= crxBuffer.length) {
    throw new Error('Invalid CRX3 header size');
  }

  const headerBytes = crxBuffer.subarray(12, zipOffset);
  const zipBuffer = crxBuffer.subarray(zipOffset);
  if (zipBuffer.length < 22 || zipBuffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('CRX3 payload is not a valid ZIP archive');
  }
  if (zipBuffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) < 0) {
    throw new Error('CRX3 ZIP payload is missing EOCD record');
  }

  const headerFields = decodeProtobufFields(headerBytes);
  const signedDataField = headerFields.find(f => f.fieldNumber === 10000 && f.wireType === 2);
  if (!signedDataField) {
    throw new Error('CRX3 header missing signed_header_data (field 10000)');
  }

  const signedHeaderData = signedDataField.value;
  const signedFields = decodeProtobufFields(signedHeaderData);
  const crxIdField = signedFields.find(f => f.fieldNumber === 1 && f.wireType === 2);
  if (!crxIdField || crxIdField.value.length !== 16) {
    throw new Error('CRX3 SignedData missing valid 16-byte crx_id');
  }
  const crxId = crxIdField.value;
  const extensionId = crxIdToExtensionId(crxId);

  const rsaProofFields = headerFields.filter(f => f.fieldNumber === 2 && f.wireType === 2);
  const ecdsaProofFields = headerFields.filter(f => f.fieldNumber === 3 && f.wireType === 2);
  const allProofs = [
    ...rsaProofFields.map(f => ({ alg: 'rsa', raw: f.value })),
    ...ecdsaProofFields.map(f => ({ alg: 'ecdsa', raw: f.value })),
  ];
  if (!allProofs.length) {
    throw new Error('CRX3 header contains no cryptographic proofs');
  }

  const signingPayload = buildSignedPayload(signedHeaderData, zipBuffer);
  let matchedDeveloperProof = false;

  for (const proof of allProofs) {
    const parts = decodeProtobufFields(proof.raw);
    const pubField = parts.find(f => f.fieldNumber === 1 && f.wireType === 2);
    const sigField = parts.find(f => f.fieldNumber === 2 && f.wireType === 2);
    if (!pubField || !sigField) continue;

    const pubKeyObj = crypto.createPublicKey({
      key: pubField.value,
      format: 'der',
      type: 'spki',
    });
    const verified = crypto.verify('sha256', signingPayload, pubKeyObj, sigField.value);
    if (!verified) {
      throw new Error(`CRX3 ${proof.alg.toUpperCase()} signature verification failed`);
    }
    const derived = computeExtensionId(pubField.value);
    if (derived.crxId.equals(crxId)) {
      matchedDeveloperProof = true;
    }
  }

  if (!matchedDeveloperProof) {
    throw new Error('CRX3 header has no valid signature matching crx_id');
  }

  return {
    ok: true,
    version,
    extensionId,
    headerSize,
    zipSize: zipBuffer.length,
    proofCount: allProofs.length,
  };
}

module.exports = {
  CRX3_MAGIC,
  CRX3_VERSION,
  encodeVarint,
  decodeVarint,
  encodeBytesField,
  decodeProtobufFields,
  computeExtensionId,
  crxIdToExtensionId,
  loadOrCreatePrivateKey,
  packCrx3,
  verifyCrx3,
};
