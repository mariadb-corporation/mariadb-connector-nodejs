//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import Collations from '../../../lib/const/collations.js';

// A string parameter of the binary protocol is sent as its length in bytes, then its bytes.
// When the buffer can contain the string for sure, it is encoded only once, the length being set afterwards:
// on 1 byte below 251 bytes, on 3 bytes (0xfc + 2 bytes) up to 65535 bytes.
describe('length encoded string', () => {
  const makeOut = (charset) => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromCharset(charset),
      debug: false,
      maxAllowedPacket: 16777216
    });
    const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
    out.setStream({ writeBuf: (buf) => (out.last = buf), flush: () => {} });
    return out;
  };

  const expected = (str, encoding) => {
    const data = Buffer.from(str, encoding);
    let header;
    if (data.length < 0xfb) {
      header = Buffer.from([data.length]);
    } else if (data.length < 65536) {
      header = Buffer.from([0xfc, data.length & 0xff, data.length >>> 8]);
    } else {
      header = Buffer.from([0xfd, data.length & 0xff, (data.length >>> 8) & 0xff, data.length >>> 16]);
    }
    return Buffer.concat([header, data]);
  };

  // what is sent for the string, written after `before` bytes and followed by a marker
  const wire = (charset, str, before) => {
    const out = makeOut(charset);
    out.startPacket({ sequenceNo: -1, compressSequenceNo: -1 });
    out.writeBuffer(Buffer.alloc(before, 0x2a), 0, before);
    out.writeLengthEncodedString(str);
    out.writeInt8(0x7f);
    out.flush();
    const packet = out.last;
    assert.equal(packet.readUIntLE(0, 3), packet.length - 4);
    assert.isTrue(packet.subarray(4, 4 + before).equals(Buffer.alloc(before, 0x2a)));
    assert.equal(packet[packet.length - 1], 0x7f);
    return packet.subarray(4 + before, packet.length - 1);
  };

  const repeat = (chars, len) => chars.repeat(Math.ceil(len / chars.length)).slice(0, len);

  // around 83 chars (251 bytes when all are 3 bytes long), 251 chars and 21845 chars (65535 bytes at most)
  const lengths = [0, 1, 10, 82, 83, 84, 85, 100, 125, 126, 249, 250, 251, 252, 300, 5000, 21845, 21846, 30000];
  // enough room, room for the bytes but not for 3 bytes a char, and not enough room
  const positions = [0, 100, 15000, 16000, 16370];

  const cases = {
    utf8: ['abcdefghij', 'abcdéfghij', 'é', '中文', 'a中', '😀', 'a\ud800z', '\udc00'],
    latin1: ['abcdefghij', 'abcdéfghij', 'éÿ'],
    ascii: ['abcdefghij'],
    binary: ['abcdéfghij'],
    utf16le: ['abcdefghij', 'a中é', '😀']
  };

  for (const [charset, alphabets] of Object.entries(cases)) {
    test(`same bytes as the string encoded then prefixed by its length (${charset})`, () => {
      for (const chars of alphabets) {
        for (const len of lengths) {
          const str = repeat(chars, len);
          const exp = expected(str, charset);
          for (const before of positions) {
            const res = wire(charset, str, before);
            assert.isTrue(res.equals(exp), `${JSON.stringify(chars)} length ${len} after ${before} bytes`);
          }
        }
      }
    });
  }

  test('length on 1 byte or 3 bytes according to the bytes, not to the chars', () => {
    // 250 bytes
    assert.equal(wire('utf8', 'a'.repeat(250), 0)[0], 250);
    assert.equal(wire('utf8', 'é'.repeat(125), 0)[0], 250);
    // 251 bytes and more
    assert.deepEqual([...wire('utf8', 'a'.repeat(251), 0).subarray(0, 3)], [0xfc, 251, 0]);
    assert.deepEqual([...wire('utf8', 'é'.repeat(126), 0).subarray(0, 3)], [0xfc, 252, 0]);
    assert.deepEqual([...wire('utf8', '中'.repeat(84), 0).subarray(0, 3)], [0xfc, 252, 0]);
    assert.deepEqual([...wire('utf8', '中'.repeat(21845), 0).subarray(0, 3)], [0xfc, 0xff, 0xff]);
    assert.deepEqual([...wire('utf8', '中'.repeat(21846), 0).subarray(0, 4)], [0xfd, 0x02, 0x00, 0x01]);
  });
});
