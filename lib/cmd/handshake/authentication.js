//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import Command from '../command.js';
import * as Errors from '../../misc/errors.js';
import * as Capabilities from '../../const/capabilities.js';
import Handshake from './auth/handshake.js';
import * as ServerStatus from '../../const/server-status.js';
import * as StateChange from '../../const/state-change.js';
import Collations from '../../const/collations.js';
import Crypto from 'node:crypto';
import { toHexString } from '../../misc/utils.js';
import tls from 'node:tls';
import NativePasswordAuth from './auth/native-password-auth.js';
import ClearPasswordAuth from './auth/clear-password-auth.js';
import Ed25519PasswordAuth from './auth/ed25519-password-auth.js';
import ParsecAuth from './auth/parsec-auth.js';
import PamPasswordAuth from './auth/pam-password-auth.js';
import Sha256PasswordAuth from './auth/sha256-password-auth.js';
import CachingSha2PasswordAuth from './auth/caching-sha2-password-auth.js';
import DummyFallbackAuth from './auth/dummy-fallback-auth.js';

const authenticationPlugins = {
  mysql_native_password: NativePasswordAuth,
  mysql_clear_password: ClearPasswordAuth,
  client_ed25519: Ed25519PasswordAuth,
  parsec: ParsecAuth,
  dialog: PamPasswordAuth,
  sha256_password: Sha256PasswordAuth,
  caching_sha2_password: CachingSha2PasswordAuth
};

// An authentication needs a couple of switches at most: their number is limited, for a server not to keep the
// client in the authentication phase.
const MAX_AUTHENTICATION_SWITCH = 10;

/**
 * Handle handshake.
 * see https://mariadb.com/kb/en/library/1-connecting-connecting/
 */
class Authentication extends Command {
  constructor(cmdParam, host, resolve, reject, _createSecureContext, getSocket) {
    super(cmdParam, resolve, reject);
    this.cmdParam = cmdParam;
    this._createSecureContext = _createSecureContext;
    this.getSocket = getSocket;
    this.authSwitchCount = 0;
    this.fallbackPlugin = null;
    this.plugin = new Handshake(this, host, getSocket, this.handshakeResult, reject);
  }

  onPacketReceive(packet, out, opts, info) {
    // handshake already ended in error, the connection is being closed: nothing more is handled
    if (!this.plugin.onPacketReceive) return;
    this.plugin.sequenceNo = this.sequenceNo;
    this.plugin.compressSequenceNo = this.compressSequenceNo;
    try {
      this.plugin.onPacketReceive(packet, out, opts, info);
    } catch (err) {
      // nothing is trusted before authentication ends: a packet that cannot be handled ends the
      // connection, an exception escaping from here would end the process
      if (this.plugin) this.plugin.onPacketReceive = null;
      this.throwNewError(
        `Malformed packet received from server during authentication: ${err.message}`,
        true,
        info,
        '08S01',
        Errors.client.ER_AUTHENTICATION_BAD_PACKET
      );
    }
  }

  /**
   * Whether the server certificate must be validated when processing the resulting OK/ERR packet.
   *
   * Certificate validation (self-signed fingerprint check or server identity check) is tied to the
   * TLS handshake, which only happens on the initial connection. COM_CHANGE_USER reuses the already
   * validated TLS session, and the server does not resend a fingerprint hash, so subclasses handling
   * it (see {@link ChangeUser}) skip validation.
   *
   * @returns {boolean} true if server certificate validation must be performed
   */
  validateServerCert() {
    return true;
  }

  /**
   * Fast-path handshake results :
   *  - if plugin was the one expected by server, server will send OK_Packet / ERR_Packet.
   *  - if not, server send an AuthSwitchRequest packet, indicating the specific PLUGIN to use with this user.
   *    dispatching to plugin handler then.
   *
   * @param packet    current packet
   * @param out       output buffer
   * @param opts      options
   * @param info      connection info
   * @returns {*}     return null if authentication succeed, depending on plugin conversation if not finished
   */
  handshakeResult(packet, out, opts, info) {
    const marker = packet.peek();
    switch (marker) {
      //*********************************************************************************************************
      //* AuthSwitchRequest packet
      //*********************************************************************************************************
      case 0xfe:
        this.dispatchAuthSwitchRequest(packet, out, opts, info);
        return;

      //*********************************************************************************************************
      //* OK_Packet - authentication succeeded
      //*********************************************************************************************************
      case 0x00:
        this.plugin.onPacketReceive = null;
        packet.skip(1); //skip header
        packet.skipLengthCodedNumber(); //skip affected rows
        packet.skipLengthCodedNumber(); //skip last insert id
        info.status = packet.readUInt16();
        info.charsetTracked = false;

        if (info.requireValidCert && this.validateServerCert()) {
          if (info.selfSignedCertificate) {
            // TLS was forced to trust, and certificate validation is required
            packet.skip(2); //skip warning count
            if (packet.remaining()) {
              const validationHash = packet.readBufferLengthEncoded();
              if (validationHash.length > 0) {
                if (!this.plugin.isMitmProof() || !Boolean(this.cmdParam.opts.password)) {
                  return this.throwNewError(
                    'Self signed certificates. Either set `ssl: { rejectUnauthorized: false }` ' +
                      '(trust mode) or provide server certificate to client',
                    true,
                    info,
                    '08000',
                    Errors.client.ER_SELF_SIGNED_NO_PWD
                  );
                }
                if (this.validateFingerPrint(validationHash, info)) {
                  return this.successEnd();
                }
              }
            }
            return this.throwNewError('self-signed certificate', true, info, '08000', Errors.client.ER_SELF_SIGNED);
          } else {
            // certificate is not self signed, validate server identity
            const validationFunction =
              opts.ssl === true || typeof opts.ssl.checkServerIdentity !== 'function'
                ? tls.checkServerIdentity
                : opts.ssl.checkServerIdentity;
            const identityError = validationFunction(
              typeof opts.ssl === 'object' && opts.ssl.servername ? opts.ssl.servername : opts.host,
              info.tlsCert
            );
            if (identityError) {
              return this.throwNewError(
                'certificate identify Error: ' + identityError.message,
                true,
                info,
                '08000',
                Errors.client.ER_TLS_IDENTITY_ERROR
              );
            }
          }
        }

        let mustRedirect = false;
        if (info.status & ServerStatus.SESSION_STATE_CHANGED) {
          packet.skip(2); //skip warning count
          packet.skipLengthCodedNumber();
          while (packet.remaining()) {
            const len = packet.readUnsignedLength();
            if (len > 0) {
              const subPacket = packet.subPacketLengthEncoded(len);
              while (subPacket.remaining()) {
                const type = subPacket.readUInt8();
                switch (type) {
                  case StateChange.SESSION_TRACK_SYSTEM_VARIABLES:
                    let subSubPacket;
                    do {
                      subSubPacket = subPacket.subPacketLengthEncoded(subPacket.readUnsignedLength());
                      const variable = subSubPacket.readStringLengthEncoded();
                      const value = subSubPacket.readStringLengthEncoded();

                      switch (variable) {
                        case 'character_set_client':
                          info.charsetTracked = true;
                          info.collation = Collations.fromCharset(value);
                          break;

                        case 'redirect_url':
                          if (value !== '') {
                            mustRedirect = true;
                            info.redirect(value, this.successEnd.bind(this));
                          }
                          break;

                        case 'maxscale':
                          info.maxscaleVersion = value;
                          break;

                        case 'connection_id':
                          info.threadId = parseInt(value);
                          break;

                        default:
                        //variable not used by driver
                      }
                    } while (subSubPacket.remaining() > 0);
                    break;

                  case StateChange.SESSION_TRACK_SCHEMA:
                    const subSubPacket2 = subPacket.subPacketLengthEncoded(subPacket.readUnsignedLength());
                    info.database = subSubPacket2.readStringLengthEncoded();
                    break;
                }
              }
            }
          }
        }
        if (!mustRedirect) this.successEnd();
        return;

      //*********************************************************************************************************
      //* ERR_Packet
      //*********************************************************************************************************
      case 0xff:
        this.plugin.onPacketReceive = null;
        const authErr = packet.readError(info, this.displaySql(), undefined);
        authErr.fatal = true;
        if (info.useFingerprintValidation && info.selfSignedCertificate && this.validateServerCert()) {
          // TLS was forced to trust, and certificate validation is required
          return this.plugin.throwNewError(
            'Self signed certificates. Either set `ssl: { rejectUnauthorized: false }` ' +
              '(trust mode) or provide server certificate to client',
            true,
            info,
            '08000',
            Errors.client.ER_SELF_SIGNED_NO_PWD
          );
        }
        return this.plugin.throwError(authErr, info);

      //*********************************************************************************************************
      //* unexpected
      //*********************************************************************************************************
      default:
        this.throwNewError(
          `Unexpected type of packet during handshake phase : ${marker}`,
          true,
          info,
          '42000',
          Errors.client.ER_AUTHENTICATION_BAD_PACKET
        );
    }
  }

  validateFingerPrint(validationHash, info) {
    if (validationHash.length === 0 || !info.tlsFingerprint) return false;

    // 0x01 = SHA256 encryption
    if (validationHash[0] !== 0x01) {
      const err = Errors.createFatalError(
        `Unexpected hash format for fingerprint hash encoding`,
        Errors.client.ER_UNEXPECTED_PACKET,
        this.info
      );
      if (this.opts.logger.error) this.opts.logger.error(err);
      return false;
    }

    const pwdHash = this.plugin.hash(this.cmdParam.opts);
    // authentication did not involve the password: nothing proves the server knows it
    if (!pwdHash) return false;

    // SHA256 is mandated by the server's challenge-response auth protocol (combines the
    // password hash with the server seed and TLS fingerprint); this is not password-at-rest
    // storage, so a slow KDF (bcrypt/scrypt/argon2) does not apply.
    let hash = Crypto.createHash('sha256');
    // codeql[js/insufficient-password-hash]
    let digest = hash.update(pwdHash).update(info.seed).update(Buffer.from(info.tlsFingerprint, 'hex')).digest();
    const hashHex = toHexString(digest);
    const serverValidationHex = validationHash.toString('ascii', 1, validationHash.length).toLowerCase();
    // constant-time comparison: serverValidationHex is derived from a secret token, so a
    // short-circuiting compare (===) would leak its matching prefix length to a MitM.
    const expected = Buffer.from(hashHex, 'ascii');
    const actual = Buffer.from(serverValidationHex, 'ascii');
    return expected.length === actual.length && Crypto.timingSafeEqual(expected, actual);
  }

  /**
   * Handle authentication switch request: dispatch to plugin handler.
   *
   * @param packet  packet
   * @param out     output writer
   * @param opts    options
   * @param info    connection information
   */
  dispatchAuthSwitchRequest(packet, out, opts, info) {
    if (++this.authSwitchCount > MAX_AUTHENTICATION_SWITCH) {
      this.plugin.onPacketReceive = null;
      this.throwNewError(
        `Too many authentication switch requests (maximum ${MAX_AUTHENTICATION_SWITCH}) during authentication phase`,
        true,
        info,
        '08000',
        Errors.client.ER_AUTHENTICATION_BAD_PACKET
      );
      return;
    }
    let pluginName, pluginData;
    if (info.clientCapabilities & Capabilities.PLUGIN_AUTH) {
      packet.skip(1); //header
      if (packet.remaining()) {
        //AuthSwitchRequest packet.
        pluginName = packet.readStringNullEnded();
        pluginData = packet.readBufferRemaining();
      } else {
        //OldAuthSwitchRequest
        pluginName = 'mysql_old_password';
        pluginData = info.seed.subarray(0, 8);
      }
    } else {
      pluginName = packet.readStringNullEnded('ascii');
      pluginData = packet.readBufferRemaining();
    }

    if (opts.restrictedAuth && !opts.restrictedAuth.includes(pluginName)) {
      this.throwNewError(
        `Unsupported authentication plugin ${pluginName}. Authorized plugin: ${opts.restrictedAuth.toString()}`,
        true,
        info,
        '08S01',
        Errors.client.ER_NOT_SUPPORTED_AUTH_PLUGIN
      );
      return;
    }
    try {
      this.plugin.emit('end');
      this.plugin.onPacketReceive = null;
      this.plugin = Authentication.pluginHandler(
        pluginName,
        this.plugin.sequenceNo,
        this.plugin.compressSequenceNo,
        pluginData,
        info,
        opts,
        out,
        this.cmdParam,
        this.reject,
        this.handshakeResult.bind(this)
      );
      if (this.plugin instanceof DummyFallbackAuth) {
        // number of empty packets answered is limited for the whole authentication, not for each plugin
        if (this.fallbackPlugin) this.plugin.roundTrips = this.fallbackPlugin.roundTrips;
        this.fallbackPlugin = this.plugin;
      }

      if (this.plugin.requireSecure() && !this.plugin.isSecureConnection(opts)) {
        return this.throwNewError(
          `${pluginName} authentication requires TLS or a local socket`,
          true,
          info,
          '08S01',
          Errors.client.ER_CLEAR_PASSWORD_WITHOUT_SSL
        );
      }

      if (
        info.useFingerprintValidation &&
        info.selfSignedCertificate &&
        this.validateServerCert() &&
        Boolean(this.cmdParam.opts.password) &&
        !this.plugin.isMitmProof() &&
        // nothing is sent to a plugin the driver does not know
        !(this.plugin instanceof DummyFallbackAuth)
      ) {
        return this.throwNewError(
          `Unsupported authentication plugin ${pluginName} with Self signed certificates.
        Either set 'ssl: { rejectUnauthorized: false }' (trust mode) or provide server certificate to client`,
          true,
          info,
          '08000',
          Errors.client.ER_SELF_SIGNED_BAD_PLUGIN
        );
      }

      this.plugin.start(out, opts, info);
    } catch (err) {
      this.reject(err);
    }
  }

  static pluginHandler(
    pluginName,
    packSeq,
    compressPackSeq,
    pluginData,
    info,
    opts,
    out,
    cmdParam,
    authReject,
    multiAuthResolver
  ) {
    // An account may have more than one authentication method: empty packets are answered to a plugin the driver
    // does not know, for the server to request the next method of the account, if any.
    const pluginAuth = authenticationPlugins[pluginName] || DummyFallbackAuth;
    return new pluginAuth(packSeq, compressPackSeq, pluginData, cmdParam, authReject, multiAuthResolver, pluginName);
  }
}

export default Authentication;
