//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import Crypto from 'node:crypto';
import ZLib from 'node:zlib';

import CompressionOutputStream from '../../../lib/io/compression-output-stream.js';

describe.concurrent('compression output stream', () => {
  // compressed packets written to the socket: 3 bytes payload length, sequence, then 3 bytes length of the
  // payload before compression, that is 0 when the payload is not compressed
  const send = (data) => {
    const written = [];
    const out = new CompressionOutputStream({ write: (buf) => written.push(Buffer.from(buf)) }, {}, {});
    const cmd = { compressSequenceNo: -1 };
    out.writeBuf(data, cmd);
    out.flush(true, cmd);

    const all = Buffer.concat(written);
    const packets = [];
    for (let pos = 0; pos < all.length;) {
      const len = all.readUIntLE(pos, 3);
      packets.push({
        seq: all[pos + 3],
        uncompressedLen: all.readUIntLE(pos + 4, 3),
        payload: all.subarray(pos + 7, pos + 7 + len)
      });
      pos += 7 + len;
    }
    return packets;
  };
  const content = (packets) =>
    Buffer.concat(packets.map((p) => (p.uncompressedLen === 0 ? p.payload : ZLib.inflateSync(p.payload))));

  test('small packet is not compressed', () => {
    const data = Buffer.alloc(1000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].seq, 0);
    assert.equal(packets[0].uncompressedLen, 0);
    assert.deepEqual(packets[0].payload, data);
  });

  test('packet is compressed', () => {
    const data = Buffer.alloc(100000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].uncompressedLen, data.length);
    assert.isTrue(packets[0].payload.length < data.length);
    assert.deepEqual(content(packets), data);
  });

  test('data that compression does not reduce is not compressed', () => {
    const data = Crypto.randomBytes(100000);
    assert.isTrue(ZLib.deflateSync(data).length > data.length);

    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].uncompressedLen, 0);
    assert.deepEqual(packets[0].payload, data);
  });

  test('more than 16M of data that compression does not reduce', () => {
    // once compressed, a full packet of such data is longer than the 3 bytes of the header permit
    const data = Crypto.randomBytes(0xffffff + 1000);
    const packets = send(data);
    assert.equal(packets.length, 2);
    assert.deepEqual(
      packets.map((p) => [p.seq, p.uncompressedLen, p.payload.length]),
      [
        [0, 0, 0xffffff],
        [1, 0, 1000]
      ]
    );
    assert.isTrue(content(packets).equals(data));
  });

  test('more than 16M of data that compression reduces', () => {
    const data = Buffer.alloc(0xffffff + 1000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 2);
    assert.equal(packets[0].uncompressedLen, 0xffffff);
    assert.equal(packets[1].uncompressedLen, 0);
    assert.isTrue(content(packets).equals(data));
  });
});
