//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import Collations from '../../../lib/const/collations.js';

// The socket has what is sent without copy: those bytes are never written again. What follows them in the buffer
// is used for the next packets, a new buffer being allocated only when less than 256 bytes remain.
// Not concurrent: allocations are counted.
describe('packet output stream flush', () => {
  const makeOut = (debug) => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromIndex(224),
      debug,
      debugLen: 16,
      maxAllowedPacket: 16777216,
      logger: { network: () => {} }
    });
    const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
    // what is given to the socket, without copy
    const sent = [];
    out.setStream({ writeBuf: (buf) => sent.push(buf), flush: () => {} });
    out.sent = sent;
    return out;
  };

  // sizes of the buffers allocated while fct is running
  const allocations = (fct) => {
    const sizes = [];
    const allocUnsafe = Buffer.allocUnsafe;
    Buffer.allocUnsafe = (size) => {
      sizes.push(size);
      return allocUnsafe(size);
    };
    try {
      fct();
    } finally {
      Buffer.allocUnsafe = allocUnsafe;
    }
    return sizes;
  };

  // true when 2 buffers have bytes in common.
  // Buffers allocated one after the other can be parts of the same ArrayBuffer: Buffer.allocUnsafe() takes
  // them from a pool when smaller than half of Buffer.poolSize, that is 8K until Node.js 22, 64K since Node.js 24.
  const overlap = (buf1, buf2) =>
    buf1.buffer === buf2.buffer &&
    buf1.byteOffset < buf2.byteOffset + buf2.length &&
    buf2.byteOffset < buf1.byteOffset + buf1.length;

  for (const debug of [false, true]) {
    const mode = debug ? 'debug' : 'no debug';

    test(`flush goes on in the same buffer, after what has been sent (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      const slab = out.buf;
      assert.equal(slab.length, 16384);
      let offset = 0;
      for (const flush of ['flush', 'flushPacket', 'flush']) {
        out.startPacket(cmd);
        out.writeInt8(0x03);
        out.writeStringAscii('SELECT 1');
        assert.deepEqual(
          allocations(() => out[flush]()),
          [],
          flush
        );
        const packet = out.sent.pop();
        assert.equal(packet.toString('ascii', 5), 'SELECT 1');
        // packet is a part of the buffer, that next packet does not overlap
        assert.strictEqual(packet.buffer, slab.buffer);
        assert.equal(packet.byteOffset, slab.byteOffset + offset);
        offset += packet.length;
        assert.strictEqual(out.buf.buffer, slab.buffer);
        assert.equal(out.buf.byteOffset, slab.byteOffset + offset);
        assert.equal(out.buf.length, 16384 - offset);
        assert.equal(out.pos, 4);
      }
    });

    test(`packets sent from the same buffer are not changed by the following ones (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      const expected = [];
      // more than the 16K of one buffer
      for (let i = 0; i < 300; i++) {
        const sql = `SELECT ${i} /* ${String.fromCharCode(97 + (i % 26)).repeat(i % 180)} */`;
        expected.push(sql);
        out.startPacket(cmd);
        out.writeInt8(0x03);
        out.writeString(sql);
        out.flush();
      }
      assert.deepEqual(
        out.sent.map((packet) => packet.toString('utf8', 5)),
        expected
      );
      for (const packet of out.sent) assert.equal(packet.readUIntLE(0, 3), packet.length - 4);
    });

    test(`no sent byte is written again, whatever the size of the packets (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      const copies = [];
      let seed = 7;
      const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      // memory still to be written must not be a part of what the socket has
      const overlapSent = (buf) => out.sent.some((packet) => overlap(packet, buf));
      for (let i = 0; i < 1500; i++) {
        const type = rnd(20);
        // mostly small packets, some that need a bigger buffer than the shared one
        const len = type < 14 ? rnd(300) : type < 18 ? rnd(8000) : type < 19 ? 16000 + rnd(1000) : rnd(300000);
        out.startPacket(cmd);
        out.writeInt8(0x03);
        out.writeString(`${i} ` + String.fromCharCode(97 + (i % 26)).repeat(len));
        if (rnd(3) === 0) {
          const bin = Buffer.alloc(rnd(40000), i & 0xff);
          out.writeBuffer(bin, 0, bin.length);
        }
        if (i % 2) out.flush();
        else out.flushPacket();
        copies.push(Buffer.from(out.sent[i]));
        assert.isFalse(overlapSent(out.buf), `current buffer, packet ${i}`);
        if (out.sharedBuf !== null) assert.isFalse(overlapSent(out.sharedBuf), `buffer put aside, packet ${i}`);
      }
      assert.equal(out.sent.length, 1500);
      for (let i = 0; i < 1500; i++) assert.isTrue(out.sent[i].equals(copies[i]), `packet ${i}`);
    });

    test(`new buffer when less than 256 bytes remain (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      const send = (len) => {
        out.startPacket(cmd);
        out.writeStringAscii('a'.repeat(len - 4));
        return allocations(() => out.flush());
      };
      const slab = out.buf;
      // 256 bytes remain: still the same buffer
      assert.deepEqual(send(16384 - 256), []);
      assert.strictEqual(out.buf.buffer, slab.buffer);
      assert.equal(out.buf.length, 256);
      // less than 256 bytes remain after a packet of 5 bytes: a new one
      assert.deepEqual(send(5), [16384]);
      assert.isFalse(overlap(out.buf, slab));
      assert.equal(out.buf.length, 16384);
    });

    test(`a buffer bigger than 16K is not kept, the previous one is used again (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      const send = (str) => {
        out.startPacket(cmd);
        out.writeStringAscii(str);
        return allocations(() => out.flush());
      };
      const slab = out.buf;
      assert.deepEqual(send('first'), []);

      out.startPacket(cmd);
      out.writeStringAscii('a'.repeat(50000));
      assert.equal(out.buf.length, 131072);
      // no new buffer of 16K: back to the one that was in use, after what was sent from it
      assert.deepEqual(
        allocations(() => out.flush()),
        []
      );
      assert.strictEqual(out.buf.buffer, slab.buffer);
      assert.equal(out.buf.byteOffset, slab.byteOffset + 9);
      assert.equal(out.buf.length, 16384 - 9);
      assert.equal(out.sent[1].length, 50004);
      assert.isFalse(overlap(out.sent[1], slab));

      assert.deepEqual(send('third'), []);
      assert.equal(out.buf.byteOffset, slab.byteOffset + 18);
      assert.deepEqual(
        out.sent.map((packet) => packet.toString('ascii', 4, 9)),
        ['first', 'aaaaa', 'third']
      );

      // each bigger packet gets its own buffer, the same 16K buffer follows
      for (let i = 0; i < 3; i++) {
        out.startPacket(cmd);
        assert.deepEqual(
          allocations(() => out.writeStringAscii(String(i).repeat(20000))),
          [131072]
        );
        assert.deepEqual(
          allocations(() => out.flush()),
          []
        );
        assert.strictEqual(out.buf.buffer, slab.buffer);
        assert.equal(out.buf.byteOffset, slab.byteOffset + 18);
      }
      assert.deepEqual(
        out.sent.map((packet) => packet.toString('ascii', 4, 9)),
        ['first', 'aaaaa', 'third', '00000', '11111', '22222']
      );
    });

    test(`flush until mark keeps what follows the mark, without other allocation (${mode})`, () => {
      const out = makeOut(debug);
      const cmd = { sequenceNo: -1, compressSequenceNo: -1 };
      out.startPacket(cmd);
      out.writeStringAscii('a'.repeat(100000));
      out.mark();
      out.writeStringAscii('b'.repeat(50000));

      // only the buffer for the 50000 bytes that follow the mark, and the 4 bytes of the header
      assert.deepEqual(
        allocations(() => out.flushBufferStopAtMark()),
        [50004]
      );
      assert.equal(out.sent.length, 1);
      assert.equal(out.sent[0].length, 100004);
      assert.equal(out.sent[0].toString('ascii', 4), 'a'.repeat(100000));
      assert.equal(out.pos, 50004);
      assert.isFalse(out.isMarked());
      assert.isTrue(out.hasDataAfterMark());
      assert.equal(out.buf.toString('ascii', 4, out.pos), 'b'.repeat(50000));

      out.flush();
      assert.equal(out.sent[1].toString('ascii', 4), 'b'.repeat(50000));
    });
  }
});
