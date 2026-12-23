//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

// noinspection JSBitwiseOperatorUsage

'use strict';

import * as Capabilities from '../const/capabilities.js';
import NativePasswordAuth from './handshake/auth/native-password-auth.js';
import Collations from '../const/collations.js';
import { collationFromOptions } from '../config/connection-options.js';
import Authentication from './handshake/authentication.js';
import packageJson from '../../package.json' with { type: 'json' };

/**
 * send a COM_CHANGE_USER: resets the connection and re-authenticates with the given credentials
 * see https://mariadb.com/kb/en/library/com_change_user/
 */
class ChangeUser extends Authentication {
  constructor(cmdParam, connOpts, resolve, reject, getSocket) {
    super(cmdParam, connOpts.host, resolve, reject, () => {}, getSocket);
    this.configAssign(connOpts, cmdParam.opts);
  }

  /**
   * COM_CHANGE_USER reuses the TLS session established (and validated) at connection time.
   * The server does not resend a certificate fingerprint hash, so certificate validation
   * must be skipped here.
   *
   * @returns {boolean} always false
   */
  validateServerCert() {
    return false;
  }

  start(out, opts, info) {
    if (opts.logger.query) opts.logger.query(`CHANGE USER to '${this.opts.user || ''}'`);
    const pwd = Array.isArray(this.opts.password) ? this.opts.password[0] : this.opts.password;
    // As in the handshake response, mysql_native_password is only answered when it is the plugin of the server
    // handshake, and when restrictedAuth permits it
    const pluginName = info.defaultPluginName;
    const permitted = !pluginName || !opts.restrictedAuth || opts.restrictedAuth.includes(pluginName);

    let authToken;
    let authPlugin;
    switch (permitted ? pluginName : null) {
      case 'mysql_native_password':
      case '':
        authToken = NativePasswordAuth.encryptSha1Password(pwd, info.seed);
        authPlugin = 'mysql_native_password';
        break;

      default:
        // Any other plugin has its own data, that the server sends in an authentication switch request. The plugin
        // of the server handshake is not claimed: the server could continue it without that request.
        authToken = Buffer.alloc(0);
        authPlugin = 'dummy_fallback_auth';
    }

    out.startPacket(this);
    out.writeInt8(0x11);
    out.writeString(this.opts.user || '');
    out.writeInt8(0);

    if (info.serverCapabilities & Capabilities.SECURE_CONNECTION) {
      out.writeInt8(authToken.length);
      out.writeBuffer(authToken, 0, authToken.length);
    } else {
      out.writeBuffer(authToken, 0, authToken.length);
      out.writeInt8(0);
    }

    if (info.clientCapabilities & Capabilities.CONNECT_WITH_DB) {
      out.writeString(this.opts.database);
      out.writeInt8(0);
      info.database = this.opts.database;
    }
    // session collation, always one of UTF-8: the one of option 'collation', default one if not set
    info.collation = this.opts.collation || Collations.fromIndex(224);
    out.writeInt16(info.collation.index);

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
      out.writeLengthEncodedString(packageJson.version);

      out.writeLengthEncodedString('_node_version');
      out.writeLengthEncodedString(process.versions.node);

      if (opts.connectAttributes !== true) {
        let attrNames = Object.keys(this.opts.connectAttributes);
        for (let k = 0; k < attrNames.length; ++k) {
          out.writeLengthEncodedString(attrNames[k]);
          out.writeLengthEncodedString(this.opts.connectAttributes[attrNames[k]]);
        }
      }

      //write end size
      out.writeInt16AtPos(initPos);
    }

    out.flush();
    this.plugin.onPacketReceive = this.handshakeResult.bind(this);
  }

  /**
   * Assign global configuration option used by result-set to current query option.
   * a little faster than Object.assign() since doest copy all information
   *
   * @param connOpts  connection global configuration
   * @param cmdOpts   current options
   */
  configAssign(connOpts, cmdOpts) {
    if (!cmdOpts) {
      this.opts = connOpts;
      return;
    }
    this.opts = cmdOpts ? Object.assign(Object.create(connOpts), cmdOpts) : connOpts;

    // collation of the options of this command if any, the one of the connection if not
    this.opts.collation = collationFromOptions(cmdOpts, this.opts.logger) || connOpts.collation;
    connOpts.password = cmdOpts.password;
  }
}

export default ChangeUser;
