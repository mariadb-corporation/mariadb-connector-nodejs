//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as Capabilities from '../../../const/capabilities.js';
import ConnectionInformation from '../../../misc/connection-information.js';

/**
 * Parser server initial handshake.
 * see https://mariadb.com/kb/en/library/1-connecting-connecting/#initial-handshake-packet
 */
class InitialHandshake {
  constructor(packet, info) {
    //protocolVersion
    packet.skip(1);
    info.serverVersion = {};
    info.serverVersion.raw = packet.readStringNullEnded();
    // thread id (4), seed (8), filler (1), capabilities (2), collation (1), status (2), capabilities (2),
    // seed length (1), filler and extended capabilities (10)
    if (packet.end - packet.pos < 31) throw new Error('initial handshake packet is truncated');
    info.threadId = packet.readUInt32();

    let seed1 = packet.readBuffer(8);
    packet.skip(1); //reserved byte

    let serverCapabilities = BigInt(packet.readUInt16());
    packet.skip(1); // server default collation: session uses the one asked in the handshake response
    info.status = packet.readUInt16();
    serverCapabilities += BigInt(packet.readUInt16()) << 16n;

    let saltLength = 0;
    if (serverCapabilities & Capabilities.PLUGIN_AUTH) {
      // Length of the whole plugin data, the 8 bytes already read included. This is not always the 20 bytes
      // scramble followed by a 0x00 of mysql_native_password: a server proposing another plugin in its
      // handshake (MDEV-12320) sends the data of that plugin, i.e. a 32 bytes nonce without terminator for
      // parsec or ed25519. The declared length covers the terminator when there is one (21 for the scramble).
      // Servers not declaring at least 20 bytes still send 12 bytes and the terminator.
      const pluginDataLength = packet.readUInt8();
      saltLength = pluginDataLength >= 20 ? pluginDataLength - 8 : 13;
    } else {
      packet.skip(1);
    }
    if (serverCapabilities & Capabilities.MYSQL) {
      packet.skip(10);
    } else {
      packet.skip(6);
      serverCapabilities += BigInt(packet.readUInt32()) << 32n;
    }

    if (serverCapabilities & Capabilities.SECURE_CONNECTION) {
      // what follows the packet in the chunk received is not plugin data
      if (packet.end - packet.pos < saltLength) throw new Error('initial handshake packet is truncated');
      let seed2 = packet.readBuffer(saltLength);
      // 20 bytes scramble (MySQL, MariaDB proposing mysql_native_password): the 0x00 that ends it is not part of it
      if (saltLength === 13 && seed2[12] === 0) seed2 = seed2.subarray(0, 12);
      this.pluginData = Buffer.concat([seed1, seed2]);
    } else {
      this.pluginData = seed1;
    }
    if (this.pluginData.length < 20) throw new Error('initial handshake seed is too short');
    // Session scramble: the first 20 bytes of the plugin data, whatever the plugin the server proposes. This is
    // what the server keeps, for mysql_native_password and to validate a self-signed certificate.
    info.seed = this.pluginData.subarray(0, 20);
    info.serverCapabilities = serverCapabilities;

    /**
     * check for MariaDB 10.x replication hack , remove fake prefix if needed
     * MDEV-4088: in 10.0+, the real version string maybe prefixed with "5.5.5-",
     * to workaround bugs in Oracle MySQL replication
     **/

    if (info.serverVersion.raw.startsWith('5.5.5-')) {
      info.serverVersion.mariaDb = true;
      info.serverVersion.raw = info.serverVersion.raw.substring('5.5.5-'.length);
    } else {
      //Support for MDEV-7780 faking server version
      info.serverVersion.mariaDb =
        info.serverVersion.raw.includes('MariaDB') || (serverCapabilities & Capabilities.MYSQL) === 0n;
    }

    if (serverCapabilities & Capabilities.PLUGIN_AUTH) {
      this.pluginName = packet.readStringNullEnded();
    } else {
      this.pluginName = '';
    }
    ConnectionInformation.parseVersionString(info);
  }
}

export default InitialHandshake;
