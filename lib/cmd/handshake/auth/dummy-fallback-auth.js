//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import PluginAuth from './plugin-auth.js';
import * as Errors from '../../../misc/errors.js';

// maximum number of empty packets answered during the authentication of a connection, as MariaDB Connector/C
const MAX_ROUND_TRIPS = 10;

/**
 * Answer to an authentication plugin the driver does not know, the same way MariaDB Connector/C does with its
 * dummy_fallback_auth plugin.
 *
 * An account may be authenticated by any plugin of a list (IDENTIFIED VIA parsec OR mysql_native_password): not
 * knowing one of those plugins must not fail the connection. An empty packet is answered: the server then fails
 * that authentication method, and requests the next one with an authentication switch.
 * The authentication fails when the server has no other method to request.
 */
class DummyFallbackAuth extends PluginAuth {
  constructor(packSeq, compressPackSeq, pluginData, cmdParam, reject, multiAuthResolver, pluginName) {
    super(cmdParam, multiAuthResolver, reject);
    this.multiAuthResolver = multiAuthResolver;
    this.pluginName = pluginName;
    this.sequenceNo = packSeq;
    this.compressSequenceNo = compressPackSeq;
    this.roundTrips = 0;
  }

  /**
   * Answer in the handshake response, when the server proposes in its initial handshake a plugin the driver does
   * not know: no authentication data, that is the first of the empty packets.
   * The server then requests the plugin of the account, or ends the authentication: only plugin data is for this
   * plugin.
   *
   * @returns {Buffer} empty authentication data
   */
  handshakeResponse() {
    this.roundTrips++;
    this.onPacketReceive = (packet, out, opts, info) => {
      const marker = packet.peek();
      if (marker === 0x00 || marker === 0xfe || marker === 0xff) return this.multiAuthResolver(packet, out, opts, info);
      return this.start(out, opts, info);
    };
    return Buffer.alloc(0);
  }

  start(out, opts, info) {
    if (this.roundTrips >= MAX_ROUND_TRIPS) return this.notSupported(info);
    this.roundTrips++;
    out.startPacket(this);
    out.writeEmptyPacket();
    this.onPacketReceive = this.response;
  }

  response(packet, out, opts, info) {
    switch (packet.peek()) {
      // OK or authentication switch: not for this plugin. Plugin data never begins with one of those, the
      // server escaping them with a 0x01 byte.
      case 0x00:
      case 0xfe:
        this.emit('send_end');
        return this.multiAuthResolver(packet, out, opts, info);

      // server has no other authentication method to request
      case 0xff:
        return this.notSupported(info, packet.readError(info));

      // data of the plugin the driver does not know: an empty packet is answered again
      default:
        return this.start(out, opts, info);
    }
  }

  notSupported(info, serverError) {
    this.emit('send_end');
    return this.throwError(
      Errors.createError(
        `Client does not support authentication protocol '${this.pluginName}' requested by server.`,
        Errors.client.ER_AUTHENTICATION_PLUGIN_NOT_SUPPORTED,
        info,
        '08004',
        null,
        true,
        undefined,
        undefined,
        serverError
      ),
      info
    );
  }
}

export default DummyFallbackAuth;
