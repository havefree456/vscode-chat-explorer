# 加入新的工具（供應者介面）

樹狀檢視、拖曳、預覽、垃圾桶都不認識 Claude Code，只透過「供應者」操作。要支援新的工具，在 `src/providers/` 寫一個供應者，並加到 `src/providers/index.js` 的清單。

## 需要先知道的事（以 ChipAgents 為例）

ChipAgents 沒有公開的儲存格式文件，動手前要在裝有它的機器上確認：

1. 對話存在哪裡：家目錄（例如 `~/.chipagents/`）、專案資料夾內，還是伺服器上？
2. 檔案格式：JSONL、JSON 還是 SQLite？一個對話一個檔案嗎？
3. 用什麼記錄對話屬於哪個工作目錄？
4. 如何接續指定的對話（指令與參數）？
5. 有沒有索引檔也要一起更新？

如果對話存在伺服器上，就無法用移動檔案的方式管理。

## 介面

```js
class Provider {
  id        // 唯一代號，例如 'chipagents'
  label     // 顯示名稱
  projects  // 對話資料夾路徑，找不到對話時顯示給使用者看

  async available()                      // 這台機器上有沒有這個工具的資料
  async scan(roots)                      // 回傳 Conversation[]；roots 是同一個根目錄的不同寫法（含解析符號連結後的路徑）
  async measure(conv)                    // 對話連同附屬檔案占用的位元組數
  async read(conv, { limit })            // 回傳 { entries, models }，格式見 src/providers/claude/transcript.js

  async search(conv, terms)              // 回傳 src/search.js 的 searchEntries() 結果，不符合時為 null
  async retention()                      // 自動清除期限 { days, source, file }，source 見 src/providers/claude/retention.js
  async setRetention(days)

  async move(conv, folder, { force })    // 回傳移動後的 Conversation
  async copy(conv, folder)               // 回傳新的 Conversation
  async rename(conv, title, { force })
  async trash(conv, { force })           // 回傳垃圾桶項目，可直接用 src/trash.js 的 Trash
  async listTrash()
  async restore(entry)
  async purge(entry)

  archiveName()                          // 打包檔的預設檔名
  async pack(roots, dest, { keepFolders, only, onProgress, signal }) // 打包，回傳 { conversations, size, memoryOnly }；only 是只打包的對話檔 Set，onProgress 收到 0～1
  async openPackage(file, { onProgress, signal }) // 讀取並檢查打包檔，回傳 Package

  async countOlderThan(days)             // 所有資料夾中，超過天數沒有更新的對話個數
  async state(conv)                      // 即時查詢使用狀態

  env                                    // 從這裡啟動工具時要加上的環境變數
  portableCommand(conv)                  // 可以貼到任何終端機的接續指令，包含環境變數
  resumeCommand(conv)                    // 在 conv.folder 執行的接續指令
  newCommand()                           // 開新對話的指令
}
```

`Conversation` 的欄位：

| 欄位 | 說明 |
|---|---|
| `provider`、`id`、`file` | 供應者代號、對話編號、主檔路徑。`provider` 加 `file` 必須唯一 |
| `folder` | 所屬工作目錄的絕對路徑，決定顯示在樹上的位置 |
| `title`、`firstPrompt` | 標題與第一個問題 |
| `createdAt`、`updatedAt`、`size` | 毫秒時間戳與主檔的位元組數 |
| `bytes`、`measured` | 占用容量，以及它是否已算好。未算好時先填 `size`，介面會在背景呼叫 `measure()` |
| `expiresAt` | 會被工具自動清除的時間；不會清除時為 `null` |
| `state` | `live` 使用中、`maybe` 無法確定、`idle` 沒有使用 |
| `headless`、`branch` | 選用：非互動執行、Git 分支 |

無法確定對話是否使用中、且 `force` 不為真時，丟出 `code` 為 `'MAYBE_LIVE'` 的錯誤，介面會詢問使用者，確認後以 `force: true` 重試。垃圾桶項目需要 `provider`、`id`、`title`、`folder`、`deletedAt`、`bytes`。

`Package` 的介面：

| 成員 | 說明 |
|---|---|
| `info` | `{ conversations, bytes, host, user, root, createdAt, keepFolders }` |
| `plan(folder)` | 比對目的地，回傳 `{ create, update, same, clash, blocked, fill, missing }` |
| `apply({ copyClashes, onProgress })` | 寫入，回傳 `{ created, updated, copied, skipped, same, changed, blocked, filled, keptMemory, refreshed, files }` |
| `dispose()` | 清除暫存檔，一定要呼叫 |

請比照 `test/` 為新的供應者寫測試，並用真實的 CLI 確認移動與複製後的對話可以接續。
