//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import PacketInputStream from '../../lib/io/packet-input-stream.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import Conf from '../conf.js';
import ConnOptions from '../../lib/config/connection-options.js';
import Queue from 'denque';
import Command from '../../lib/cmd/command.js';
import ConnectionInformation from '../../lib/misc/connection-information.js';
import EventEmitter from 'node:events';
import Collations from '../../lib/const/collations.js';
import * as base from '../base.js';

describe.concurrent('test PacketInputStream data', () => {
  let bigSize = 20 * 1024 * 1024 - 1;
  let buf;
  const info = new ConnectionInformation({});
  // the reader reports an unrecoverable packet through the connection information, which Connection
  // wires to its own fatalError: the connection is closed rather than left with a broken stream
  const infoWithFatalError = (onFatalError) => new ConnectionInformation({}, null, onFatalError);
  const unexpectedPacket = (packet) => {
    throw new Error('unexpected packet');
  };

  class EmptyCmd extends Command {
    constructor(callback) {
      super(new EventEmitter());
      this.callback = callback;
      this.onPacketReceive = this.skipResults;
    }

    skipResults(packet, out, opts, info) {
      this.callback(packet);
      return null;
    }
  }

  beforeAll(() => {
    buf = Buffer.alloc(bigSize);
    for (let i = 0; i < buf.length; i++) {
      buf[i] = 65 + (i % 26);
    }
  });

  test('small complete packet', () => {
    let buf = Buffer.from([5, 0, 0, 0, 1, 2, 3, 4, 5]);
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf.subarray(packet.pos, packet.end));
      })
    );
    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(buf);
  });

  test('small packet multi part header', () => {
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf.subarray(packet.pos, packet.end));
      })
    );
    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(Buffer.from([5]));
    pis.onData(Buffer.from([0, 0, 0, 1, 2, 3, 4, 5]));
  });

  test('small packet multi part header 2', () => {
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf.subarray(packet.pos, packet.end));
      })
    );

    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(Buffer.from([5, 0]));
    pis.onData(Buffer.from([0, 0, 1, 2, 3, 4, 5]));
  });

  test('small packet multi part header 3', () => {
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf.subarray(packet.pos, packet.end));
      })
    );

    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(Buffer.from([5, 0]));
    pis.onData(Buffer.from([0]));
    pis.onData(Buffer.from([0, 1, 2, 3, 4, 5]));
  });

  test('small packet multi part header 4', () => {
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf.subarray(packet.pos, packet.end));
      })
    );

    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(Buffer.from([5, 0]));
    pis.onData(Buffer.from([0, 0]));
    pis.onData(Buffer.from([1, 2, 3, 4, 5]));
  });

  test('small packet multi part data', () => {
    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(Buffer.from([1, 2, 3, 4, 5]), packet.buf);
      })
    );

    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(Buffer.from([5, 0, 0, 0, 1, 2]));
    pis.onData(Buffer.from([3, 4, 5]));
  });

  test('big packet multi part data', async (done) => {
    await new Promise((resolve, reject) => {
      const queue = new Queue();
      queue.push(
        new EmptyCmd((packet) => {
          assert.isTrue(buf.equals(packet.buf));
          resolve();
        })
      );

      let pis = new PacketInputStream(
        unexpectedPacket,
        queue,
        null,
        Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
        info
      );
      // post-authentication: reassembly is bounded by the connection value
      pis.maxAllowedPacket = pis.opts.maxAllowedPacket;
      pis.onData(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x00]), buf.slice(0, 16777215)]));
      pis.onData(Buffer.concat([Buffer.from([0x00, 0x00, 0x40, 0x01]), buf.slice(16777215)]));
    });
  }, 300000);

  test('big packet multi part data with part', async () => {
    await new Promise((resolve, reject) => {
      const queue = new Queue();
      queue.push(
        new EmptyCmd((packet) => {
          assert.isTrue(buf.equals(packet.buf));
          resolve();
        })
      );

      let pis = new PacketInputStream(
        unexpectedPacket,
        queue,
        null,
        Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
        info
      );
      // post-authentication: reassembly is bounded by the connection value
      pis.maxAllowedPacket = pis.opts.maxAllowedPacket;
      pis.onData(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x00]), buf.slice(0, 1000000)]));
      pis.onData(buf.slice(1000000, 2000000));
      pis.onData(buf.slice(2000000, 16777215));
      pis.onData(Buffer.concat([Buffer.from([0x00, 0x00, 0x40, 0x01]), buf.slice(16777215, 17777215)]));
      pis.onData(buf.slice(17777215));
    });
  }, 300000);

  test('packet size with byte > 128', () => {
    let buf = Buffer.alloc(140);
    buf[0] = 0x88;
    buf[4] = 1;
    buf[5] = 2;

    let bufRes = Buffer.alloc(136);
    buf[0] = 1;
    buf[1] = 2;

    const queue = new Queue();
    queue.push(
      new EmptyCmd((packet) => {
        assert.deepEqual(bufRes, packet.buf);
      })
    );
    let pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      info
    );
    pis.onData(buf);
  });

  // CONJS-358: multi-part packet reassembly must be refused before authentication completes,
  // otherwise a malicious/MitM server can stream endless 0xffffff fragments and exhaust memory.
  // Before authentication the connection is bounded to 1Mb, so a 0xffffff fragment is refused on its
  // announced size alone — none of its payload is ever buffered.
  test('rejects a multi-part packet reassembled before authentication', () => {
    const queue = new Queue();
    queue.push(new EmptyCmd(() => assert.fail('no packet must be dispatched from a rejected fragment')));
    let fatalErr = null;
    const pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      infoWithFatalError((err) => (fatalErr = err))
    );
    // handshake phase: the 0xffffff header announces 16Mb, past the 1Mb bound, so the connection is
    // torn down on the first data event without dispatching or buffering anything.
    pis.onData(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x00]), buf.subarray(0, 1000000)]));
    assert.isNotNull(fatalErr);
    assert.equal(fatalErr.errno, 45011); // ER_UNEXPECTED_PACKET
    assert.include(fatalErr.message, 'before authentication');
    assert.isNull(pis.parts); // nothing buffered
  });

  test('permits multi-part reassembly once authentication has completed', () => {
    const queue = new Queue();
    let received = null;
    queue.push(new EmptyCmd((packet) => (received = packet)));
    let fatalErr = null;
    const pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      infoWithFatalError((err) => (fatalErr = err))
    );
    // post-authentication: reassembly is bounded by the connection value
    pis.maxAllowedPacket = pis.opts.maxAllowedPacket;
    // a 0xffffff fragment followed by a terminating shorter fragment reassembles normally
    pis.onData(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x00]), Buffer.alloc(16777215, 7)]));
    pis.onData(Buffer.from([2, 0, 0, 1, 8, 8]));
    assert.isNull(fatalErr);
    assert.isNotNull(received);
  });

  test('refuses a packet announcing more than maxAllowedPacket once authenticated', () => {
    const queue = new Queue();
    queue.push(new EmptyCmd(() => assert.fail('no packet must be dispatched from a refused packet')));
    let fatalErr = null;
    const pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      infoWithFatalError((err) => (fatalErr = err))
    );
    pis.maxAllowedPacket = 1000;
    // header announces 2000 bytes, twice the permitted value: refused before the payload arrives
    pis.onData(Buffer.from([0xd0, 0x07, 0x00, 0x00]));
    assert.isNotNull(fatalErr);
    assert.equal(fatalErr.errno, 45011); // ER_UNEXPECTED_PACKET
    assert.include(fatalErr.message, 'exceeds maxAllowedPacket');
    assert.notInclude(fatalErr.message, 'before authentication');
    assert.isNull(pis.parts);
  });

  test('refuses multi-part reassembly growing past maxAllowedPacket', () => {
    const queue = new Queue();
    queue.push(new EmptyCmd(() => assert.fail('no packet must be dispatched from a refused packet')));
    let fatalErr = null;
    const pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      infoWithFatalError((err) => (fatalErr = err))
    );
    pis.maxAllowedPacket = 20 * 1024 * 1024; //20Mb: one full fragment fits, two do not
    pis.onData(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0x00]), buf.subarray(0, 16777215)]));
    assert.isNull(fatalErr); // 16Mb reassembled so far, still within bounds
    // a second 0xffffff fragment would take the total to 32Mb: refused
    pis.onData(Buffer.from([0xff, 0xff, 0xff, 0x01]));
    assert.isNotNull(fatalErr);
    assert.include(fatalErr.message, 'exceeds maxAllowedPacket');
    assert.isNull(pis.parts); // reassembly buffer released
  });

  test('accepts a packet exactly at maxAllowedPacket', () => {
    const queue = new Queue();
    let received = null;
    queue.push(new EmptyCmd((packet) => (received = packet)));
    let fatalErr = null;
    const pis = new PacketInputStream(
      unexpectedPacket,
      queue,
      null,
      Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
      infoWithFatalError((err) => (fatalErr = err))
    );
    pis.maxAllowedPacket = 5; // boundary is inclusive: a 5 byte packet must pass
    pis.onData(Buffer.from([5, 0, 0, 0, 1, 2, 3, 4, 5]));
    assert.isNull(fatalErr);
    assert.isNotNull(received);
  });

  // The packets following the first one of a chunk are read by a loop of their own.
  describe.concurrent('packets following another one in the same chunk', () => {
    const newStream = (queue, onFatalError, onUnexpectedPacket = unexpectedPacket) =>
      new PacketInputStream(
        onUnexpectedPacket,
        queue,
        null,
        Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
        infoWithFatalError(onFatalError)
      );
    // command ending when receiving a packet beginning with this byte
    const cmdEndingWith = (endByte, received) => {
      const cmd = {
        onPacketReceive: (packet) => {
          received.push(Buffer.from(packet.buf.subarray(packet.pos, packet.end)));
          if (packet.end > packet.pos && packet.buf[packet.pos] === endByte) cmd.onPacketReceive = null;
        }
      };
      return cmd;
    };

    test('refuses an incomplete packet announcing more than maxAllowedPacket', () => {
      const queue = new Queue();
      const received = [];
      queue.push(cmdEndingWith(0xfd, received));
      let fatalErr = null;
      const pis = newStream(queue, (err) => (fatalErr = err));
      pis.maxAllowedPacket = 1000;
      // a packet of 2 bytes, then a header announcing 2000 bytes, with its 3 first bytes
      pis.onData(Buffer.from([2, 0, 0, 0, 1, 2, 0xd0, 0x07, 0x00, 0x01, 1, 2, 3]));
      assert.equal(received.length, 1);
      assert.isNotNull(fatalErr, 'refused without waiting for the next chunk');
      assert.equal(fatalErr.errno, 45011); // ER_UNEXPECTED_PACKET
      assert.include(fatalErr.message, 'Packet size 2000 exceeds maxAllowedPacket (1000)');
      assert.isNull(pis.parts, 'nothing of the refused packet is buffered');
    });

    // An OK packet ending a multi-results or the last column of a prepare response begins like a row:
    // the command it ends was still the current command, and still in the queue, until another packet came.
    // commit() then considered a command to be in progress, sending a COMMIT without transaction.
    test('a command ended by a packet that is not the first of a chunk does not remain current', () => {
      const queue = new Queue();
      const received = [];
      const cmd = cmdEndingWith(0x00, received);
      queue.push(cmd);
      const pis = newStream(queue, (err) => assert.fail(err.message));
      // 2 packets not ending the command, then the packet ending it, last of the chunk
      pis.onData(Buffer.from([1, 0, 0, 0, 5, 2, 0, 0, 1, 6, 7, 3, 0, 0, 2, 0, 8, 9]));
      assert.deepEqual(received, [Buffer.from([5]), Buffer.from([6, 7]), Buffer.from([0, 8, 9])]);
      assert.isNull(cmd.onPacketReceive);
      assert.isNull(pis._cmd, 'the ended command is not the current command anymore');
      assert.equal(queue.length, 0, 'the ended command is not queued anymore');
    });

    test('packets following the one ending a command are for the next command', () => {
      const queue = new Queue();
      const received1 = [];
      const received2 = [];
      const cmd1 = cmdEndingWith(0x00, received1);
      const cmd2 = cmdEndingWith(0x00, received2);
      const notStarted = { onPacketReceive: undefined };
      queue.push(cmd1);
      queue.push(cmd2);
      queue.push(notStarted);
      const unexpected = [];
      const pis = newStream(
        queue,
        (err) => assert.fail(err.message),
        (packet) => unexpected.push(Buffer.from(packet.buf.subarray(packet.pos, packet.end)))
      );
      pis.onData(
        Buffer.from([1, 0, 0, 0, 5, 1, 0, 0, 1, 0, 1, 0, 0, 0, 6, 2, 0, 0, 1, 7, 8, 1, 0, 0, 2, 0, 1, 0, 0, 0, 9])
      );
      assert.deepEqual(received1, [Buffer.from([5]), Buffer.from([0])]);
      assert.deepEqual(received2, [Buffer.from([6]), Buffer.from([7, 8]), Buffer.from([0])]);
      // last packet has no command to be given to: reported, the command not started yet being kept
      assert.deepEqual(unexpected, [Buffer.from([9])]);
      assert.equal(queue.length, 1);
      assert.equal(queue.peek(), notStarted);
    });

    // an OK packet can change the charset of the connection (SET NAMES ... with session tracking):
    // the packets following it, even in the same chunk, are in that charset.
    test('a packet following a charset change in the same chunk is decoded with the new charset', () => {
      const queue = new Queue();
      const opts = Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig));
      const decoded = [];
      queue.push({
        onPacketReceive: (packet) => {
          if (packet.peek() === 0x00) {
            opts.emit('collation', Collations.fromCharset('latin1'));
          } else {
            decoded.push(packet.readStringLengthEncoded());
          }
        }
      });
      const pis = new PacketInputStream(unexpectedPacket, queue, null, opts, info);
      pis.changeEncoding(Collations.fromCharset('utf8mb4'));
      // 'é' in utf8, packet changing the charset, 'é' in latin1 twice
      pis.onData(Buffer.from([3, 0, 0, 0, 2, 0xc3, 0xa9, 1, 0, 0, 1, 0x00, 2, 0, 0, 2, 1, 0xe9, 2, 0, 0, 3, 1, 0xe9]));
      assert.deepEqual(decoded, ['é', 'é', 'é']);
    });

    test('an empty packet is given to the command like any other', () => {
      const queue = new Queue();
      const received = [];
      const cmd = cmdEndingWith(0x00, received);
      queue.push(cmd);
      const pis = newStream(queue, (err) => assert.fail(err.message));
      // 1 byte, empty packet followed by a header beginning with 0xfe, then by one beginning with 0x02
      pis.onData(
        Buffer.from([1, 0, 0, 0, 5, 0, 0, 0, 1, 0xfe, 0, 0, 2, ...Buffer.alloc(0xfe, 7), 0, 0, 0, 3, 2, 0, 0, 4, 0, 1])
      );
      assert.equal(received.length, 5);
      assert.deepEqual(received[0], Buffer.from([5]));
      assert.equal(received[1].length, 0);
      assert.equal(received[2].length, 0xfe);
      assert.equal(received[3].length, 0);
      assert.deepEqual(received[4], Buffer.from([0, 1]));
      assert.isNull(pis._cmd);
      assert.equal(queue.length, 0);
    });
  });

  // a command is only given its onPacketReceive when it starts, so a command queued behind a
  // big send has none at all. currentCmd() discarding it would lose its response for good: only
  // a command that ended, which sets onPacketReceive to null, may be dropped. Same bug and fix as
  // Connection.activeReceiveCmd() in 1d9ae05, which this stream does not share code with.
  describe.concurrent('currentCmd (mirrors 1d9ae05)', () => {
    const newStream = () =>
      new PacketInputStream(
        unexpectedPacket,
        new Queue(),
        null,
        Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
        info
      );

    test('a command queued but not started yet is never discarded', () => {
      const pis = newStream();
      const notStarted = { onPacketReceive: undefined }; // as built by Query/Execute before start()
      pis.receiveQueue.push(notStarted);

      assert.equal(pis.currentCmd(), notStarted, 'a command not started yet is still pending');
      assert.equal(pis.receiveQueue.length, 1, 'it must stay queued');
    });

    test('an ended command queued ahead of a not started one is dropped, the other kept', () => {
      const pis = newStream();
      const ended = { onPacketReceive: null };
      const notStarted = { onPacketReceive: undefined };
      pis.receiveQueue.push(ended);
      pis.receiveQueue.push(notStarted);

      assert.equal(pis.currentCmd(), notStarted);
      assert.equal(pis.receiveQueue.length, 1);
      assert.equal(pis.receiveQueue.peek(), notStarted);
    });

    // currentCmd() now keeps a not-started command in the queue instead of discarding it, so
    // receivePacketBasic/Debug must not blindly call its (nonexistent) onPacketReceive if a
    // packet arrives while it is still the only thing queued: nothing was ever sent for it, so
    // no packet can legitimately be meant for it either.
    test('a packet arriving for a not-started command is reported unexpected, not dispatched', () => {
      const queue = new Queue();
      const notStarted = { onPacketReceive: undefined };
      queue.push(notStarted);
      let reported = null;
      const pis = new PacketInputStream(
        (packet) => (reported = packet),
        queue,
        null,
        Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig)),
        info
      );

      assert.doesNotThrow(() => pis.onData(Buffer.from([5, 0, 0, 0, 1, 2, 3, 4, 5])));
      assert.isNotNull(reported, 'unexpectedPacket must be called');
      assert.equal(queue.length, 1, 'the not-started command must remain queued');
    });
  });

  test('collation change', () => {
    const opts = Object.assign(new EventEmitter(), new ConnOptions(Conf.baseConfig));
    const queue = new Queue();
    let pis = new PacketInputStream(unexpectedPacket, queue, null, opts, info);
    if (base.utf8Collation()) {
      assert.equal(pis.encoding, 'utf8');
    }
    opts.emit('collation', Collations.fromName('BIG5_CHINESE_CI'));
    assert.equal(pis.encoding, 'big5');
  });
});
