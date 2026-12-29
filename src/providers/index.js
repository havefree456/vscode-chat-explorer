'use strict';
// 供應者清單。要支援新的工具（例如 ChipAgents），寫好供應者後在這裡加一行即可，見 docs/PROVIDER.md。

const { ClaudeProvider } = require('./claude');

/** @param {(key: string) => any} setting 讀取 chatExplorer.* 設定 */
function createProviders(setting) {
  return [
    new ClaudeProvider({ configDir: setting('claude.configDir'), command: setting('claude.command') }),
  ];
}

module.exports = { createProviders };
