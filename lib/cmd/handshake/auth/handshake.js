//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

import PluginAuth from './plugin-auth.js';
import InitialHandshake from './initial-handshake.js';
import ClientCapabilities from '../client-capabilities.js';
import * as Capabilities from '../../../const/capabilities.js';
import SslRequest from '../ssl-request.js';
import * as Errors from '../../../misc/errors.js';
import { handshakeMaxPacketSize } from '../../../config/connection-options.js';
import NativePasswordAuth from './native-password-auth.js';
import ParsecAuth from './parsec-auth.js';
import DummyFallbackAuth from './dummy-fallback-auth.js';
import Collations from '../../../const/collations.js';
import Crypto from 'node:crypto';
import os from 'node:os';
import packageJson from '../../../../package.json' with { type: 'json' };

const driverVersion = packageJson.version;

/**
 * Handshake response
 */
class Handshake extends PluginAuth {
  constructor(auth, host, getSocket, multiAuthResolver, reject) {
    super(null, multiAuthResolver, reject);
    this.sequenceNo = 0;
    this.compressSequenceNo = 0;
    this.auth = auth;
    this.getSocket = getSocket;
    this.counter = 0;
    this.onPacketReceive = this.parseHandshakeInit;
    this.host = host;
  }

  start(out, opts, info) {}

  parseHandshakeInit(packet, out, opts, info) {
    if (packet.peek() === 0xff) {
      //in case that some host is not permit to connect the server
      const authErr = packet.readError(info);
      authErr.fatal = true;
      return this.throwError(authErr, info);
    }

    let handshake = new InitialHandshake(packet, info);
    ClientCapabilities(opts, info);
    this.pluginName = handshake.pluginName;
    this.pluginData = handshake.pluginData;
    // Nothing is answered to a plugin that restrictedAuth does not permit: what that plugin requires does not apply
    const permitted = !opts.restrictedAuth || opts.restrictedAuth.includes(this.pluginName);

    if (permitted && this.requireSecure() && !this.isSecureConnection(opts)) {
      return this.throwNewError(
        `${this.pluginName} authentication requires TLS or a local socket`,
        true,
        info,
        '08S01',
        Errors.client.ER_CLEAR_PASSWORD_WITHOUT_SSL
      );
    }

    if (opts.ssl) {
      if (info.serverCapabilities & Capabilities.SSL) {
        info.clientCapabilities |= Capabilities.SSL;
        SslRequest(this, out, info, opts);
        // Authentication only continues once TLS is established: the guards protecting the password
        // rely on the certificate state, which is unknown until then (CONJS-393).
        this.onPacketReceive = this.packetBeforeTls;
        this.auth._createSecureContext(info, () => {
          // handshake has been refused meanwhile, the connection is being closed
          if (this.onPacketReceive !== this.packetBeforeTls) return;

          // mark self-signed error only if was not explicitly forced
          const secureSocket = this.getSocket();
          info.selfSignedCertificate = !secureSocket.authorized;
          info.tlsAuthorizationError = secureSocket.authorizationError;
          const serverCert = secureSocket.getPeerCertificate(false);
          info.tlsCert = serverCert;
          info.tlsFingerprint = Handshake.computeTlsFingerprint(info, serverCert);

          if (
            info.useFingerprintValidation &&
            info.selfSignedCertificate &&
            Boolean(opts.password) &&
            permitted &&
            !this.isMitmProof()
          ) {
            return this.throwNewError(
              `Unsupported authentication plugin ${this.pluginName} with Self signed certificates.
        Either set 'ssl: { rejectUnauthorized: false }' (trust mode) or provide server certificate to client`,
              true,
              info,
              '08000',
              Errors.client.ER_SELF_SIGNED_BAD_PLUGIN
            );
          }

          this.onPacketReceive = this.auth.handshakeResult.bind(this.auth);
          Handshake.send.call(this, this, out, opts, this.pluginName, info);
        });
        return;
      } else {
        return this.throwNewError(
          'Trying to connect with ssl, but ssl not enabled in the server',
          true,
          info,
          '08S01',
          Errors.client.ER_SERVER_SSL_DISABLED
        );
      }
    } else {
      this.onPacketReceive = this.auth.handshakeResult.bind(this.auth);
      Handshake.send(this, out, opts, this.pluginName, info);
    }
  }

  /**
   * Packet received between the SSLRequest and the end of the TLS handshake.
   * The server has nothing to send in that window: such a packet was sent in clear, behind the
   * initial handshake packet, and handling it would run an authentication plugin before the
   * certificate state is known. The connection is refused.
   *
   * @param packet  unexpected packet
   * @param out     output writer
   * @param opts    connection options
   * @param info    connection information
   */
  packetBeforeTls(packet, out, opts, info) {
    return this.throwNewError(
      'Unexpected packet received before TLS was established',
      true,
      info,
      '08S01',
      Errors.client.ER_UNEXPECTED_PACKET
    );
  }

  isMitmProof() {
    return this.pluginName !== 'mysql_clear_password';
  }

  requireSecure() {
    return this.pluginName === 'mysql_clear_password';
  }

  hash(conf) {
    // mysql_native_password hash
    let hash = Crypto.createHash('sha1');
    // codeql[js/insufficient-password-hash]
    let stage1 = hash.update(conf.password, 'utf8').digest();
    hash = Crypto.createHash('sha1');
    return hash.update(stage1).digest();
  }

  /**
   * Send Handshake response packet
   * see https://mariadb.com/kb/en/library/1-connecting-connecting/#handshake-response-packet
   *
   * @param cmd         current handshake command
   * @param out         output writer
   * @param opts        connection options
   * @param pluginName  plugin name
   * @param info        connection information
   */
  static send(cmd, out, opts, pluginName, info) {
    out.startPacket(cmd);
    info.defaultPluginName = pluginName;
    const pwd = Array.isArray(opts.password) ? opts.password[0] : opts.password;
    // The plugin the server proposes is the one it expects accounts to use (MDEV-12320), not a request.
    // Without password, mysql_native_password is answered, accounts without password using it most of the time.
    if (!pwd && pluginName !== 'mysql_clear_password') pluginName = 'mysql_native_password';
    // Nothing is answered to a plugin that restrictedAuth does not permit
    const permitted = !pluginName || !opts.restrictedAuth || opts.restrictedAuth.includes(pluginName);

    let authToken;
    let authPlugin;
    switch (permitted ? pluginName : null) {
      case 'mysql_clear_password':
        authToken = Buffer.from(pwd || '');
        authPlugin = 'mysql_clear_password';
        break;

      case 'parsec': {
        if (cmd.pluginData.length !== 32) {
          return cmd.throwNewError(
            `parsec authentication requires a 32 bytes nonce, server sent ${cmd.pluginData.length} bytes`,
            true,
            info,
            '08S01',
            Errors.client.ER_AUTHENTICATION_BAD_PACKET
          );
        }
        const parsec = new ParsecAuth(
          cmd.sequenceNo,
          cmd.compressSequenceNo,
          cmd.pluginData,
          cmd.auth.cmdParam,
          cmd.auth.reject,
          cmd.auth.handshakeResult.bind(cmd.auth)
        );
        authToken = parsec.handshakeResponse(opts, info);
        authPlugin = 'parsec';
        cmd.auth.plugin = parsec;
        break;
      }

      // proposed by the server, or server without authentication plugins
      case 'mysql_native_password':
      case '':
        authToken = NativePasswordAuth.encryptSha1Password(pwd, info.seed);
        authPlugin = 'mysql_native_password';
        break;

      default: {
        // Plugin that cannot answer in the handshake response, that the driver does not know or that is not
        // permitted: nothing is answered, like MariaDB Connector/C does, no password hash being sent to a server
        // that has not asked for it. The server then requests the plugin of the account with an authentication
        // switch.
        const fallback = new DummyFallbackAuth(
          cmd.sequenceNo,
          cmd.compressSequenceNo,
          cmd.pluginData,
          cmd.auth.cmdParam,
          cmd.auth.reject,
          cmd.auth.handshakeResult.bind(cmd.auth),
          pluginName
        );
        authToken = fallback.handshakeResponse();
        authPlugin = 'dummy_fallback_auth';
        cmd.auth.plugin = cmd.auth.fallbackPlugin = fallback;
      }
    }
    out.writeInt32(Number(info.clientCapabilities & BigInt(0xffffffff)));
    out.writeInt32(handshakeMaxPacketSize(opts)); // max packet size

    // session collation, always one of UTF-8: the one of option 'collation' if its id fits in one byte, default one
    // if not, an additional command SET NAMES utf8mb4 COLLATE yy being then issued
    info.collation = opts.collation && opts.collation.index <= 255 ? opts.collation : Collations.fromIndex(224);
    out.writeInt8(info.collation.index);
    for (let i = 0; i < 19; i++) {
      out.writeInt8(0);
    }

    out.writeInt32(Number(info.clientCapabilities >> 32n));

    //null encoded user
    out.writeString(opts.user || '');
    out.writeInt8(0);

    if (info.serverCapabilities & Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA) {
      out.writeLengthCoded(authToken.length);
      out.writeBuffer(authToken, 0, authToken.length);
    } else if (info.serverCapabilities & Capabilities.SECURE_CONNECTION) {
      out.writeInt8(authToken.length);
      out.writeBuffer(authToken, 0, authToken.length);
    } else {
      out.writeBuffer(authToken, 0, authToken.length);
      out.writeInt8(0);
    }

    if (info.clientCapabilities & Capabilities.CONNECT_WITH_DB) {
      out.writeString(opts.database);
      out.writeInt8(0);
      info.database = opts.database;
    }

    if (info.clientCapabilities & Capabilities.PLUGIN_AUTH) {
      out.writeString(authPlugin);
      out.writeInt8(0);
    }

    if (info.clientCapabilities & Capabilities.CONNECT_ATTRS) {
      out.writeInt8(0xfc);
      let initPos = out.pos; //save position, assuming connection attributes length will be less than 2 bytes length
      out.writeInt16(0);
      out.writeLengthEncodedString('_client_name');
      out.writeLengthEncodedString('MariaDB connector/Node');

      out.writeLengthEncodedString('_client_version');
      out.writeLengthEncodedString(driverVersion);

      if (this.host) {
        out.writeLengthEncodedString('_server_host');
        out.writeLengthEncodedString(this.host);
      }

      out.writeLengthEncodedString('_os');
      out.writeLengthEncodedString(process.platform);

      out.writeLengthEncodedString('_client_host');
      out.writeLengthEncodedString(os.hostname());

      out.writeLengthEncodedString('_node_version');
      out.writeLengthEncodedString(process.versions.node);

      if (opts.connectAttributes !== true) {
        let attrNames = Object.keys(opts.connectAttributes);
        for (let k = 0; k < attrNames.length; ++k) {
          out.writeLengthEncodedString(attrNames[k]);
          out.writeLengthEncodedString(opts.connectAttributes[attrNames[k]]);
        }
      }

      //write end size
      out.writeInt16AtPos(initPos);
    }

    out.flushPacket();
  }

  static computeTlsFingerprint(info, serverCert) {
    // getPeerCertificate() returns `{}` (truthy, but with no fingerprint256) when the peer presents no
    // certificate; guard it so we fail closed (null -> ER_SELF_SIGNED) instead of crashing (#354).
    if (
      info.useFingerprintValidation &&
      info.selfSignedCertificate &&
      serverCert &&
      typeof serverCert.fingerprint256 === 'string'
    ) {
      return serverCert.fingerprint256.replace(/:/gi, '').toLowerCase();
    }
    return null;
  }
}

export default Handshake;
