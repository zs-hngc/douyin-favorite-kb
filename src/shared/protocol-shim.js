/**
 * 协议常量（content 世界，非 ESM）
 * ---------------------------------------------------------------------------
 * content script 在 MV3 中不支持 import/export，故用 IIFE 挂到 globalThis。
 * 本文件必须与 src/shared/protocol.js 的 MSG / STATUS / SCHEMA_VERSION 保持一致；
 * 由 tools/check-protocol.mjs 做机器校验，人眼不可靠。
 */
(function () {
  'use strict';

  var MSG = Object.freeze({
    PING: 'DYKB:PING',
    ENTRY_UPSERT: 'DYKB:ENTRY_UPSERT',
    SETTINGS_GET: 'DYKB:SETTINGS_GET',
    SETTINGS_SET: 'DYKB:SETTINGS_SET',
    DIAGNOSE_PAGE: 'DYKB:DIAGNOSE_PAGE',
    IMPORT_COLLECTIONS: 'DYKB:IMPORT_COLLECTIONS',
    IMPORT_PROGRESS: 'DYKB:IMPORT_PROGRESS'
  });

  var STATUS = Object.freeze({ OK: 'ok', PARTIAL: 'partial', MISSING: 'missing' });
  var SCHEMA_VERSION = 1;
  var SETTINGS_KEY = 'settings';

  globalThis.DYKB = Object.assign(globalThis.DYKB || {}, {
    MSG: MSG,
    STATUS: STATUS,
    SCHEMA_VERSION: SCHEMA_VERSION,
    SETTINGS_KEY: SETTINGS_KEY
  });
})();
