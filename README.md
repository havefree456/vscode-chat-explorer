**English** | [繁體中文](./README.zh-TW.md)

# Chat Explorer (Claude Code)

A VS Code extension for managing Claude Code CLI conversations like a file explorer. Pick a root directory to discover all conversations used under its subfolders, organized by your actual directory tree—with rich preview, full-text search, move, duplicate, rename, recoverable trash, and cross-machine `.tar.gz` archiving.

100% offline with zero external dependencies—no network access, system Python, or external Node packages required.

> Community tool, not an official Anthropic product.

## Installation

Download `chat-explorer-0.6.2.vsix` from [Releases](https://github.com/havefree456/vscode-chat-explorer/releases), copy it to the target machine, and run:

```sh
code --install-extension chat-explorer-0.6.2.vsix
```

Or open the Extensions view in VS Code, click `⋯` → **Install from VSIX…**. Requires VS Code 1.85 or later. Tested on RHEL 8.8-compatible environments (Rocky Linux 8.8) with VS Code 1.109.5 and Claude Code 2.1.355.

## Usage

1. Click the **Chat Explorer** icon in the Activity Bar and choose **Select Root Folder**. You can type a path directly, pick from recent workspaces, or browse.
2. Expand folders and click any conversation to open it in the preview panel. Solid amber icons denote folders; chat bubble icons denote conversations; red highlights indicate sessions nearing auto-cleanup; dashed icons denote folders that no longer exist on disk.

> Your root folder is your **project workspace** (e.g., `/proj/chip`), not `~/.claude`.

The preview organizes conversations by numbered user prompts:

- Every prompt is numbered. Use the right-side **Prompts** outline to jump to any turn, use `︿` / `﹀` to step between prompts, or drag the panel's left border to resize its width.
- Consecutive tool calls and thinking blocks collapse into a single **"N steps"** summary (highlighting any failures); click to inspect arguments/outputs, with file edits rendered as inline diffs.
- Hover over any prompt, assistant reply, or code block to reveal a one-click copy button.
- Click **Copy Command** in the top navigation bar to copy the shell command to resume that session (default: `cd <path> && claude --resume <id>`, customizable with variables).
- Click **Settings** in the top-right corner of the preview to customize **language (English / 繁體中文), color theme, layout style, font size, font family, conversation width, Prompts panel width, and the resume command template** with live preview.
- When opened from full-text search results, a floating match navigator appears in the bottom-right corner to step through matches.

| Action | How |
|---|---|
| Switch language | Preview top-right **Settings**, or `⋯` menu in Conversations sidebar → **Switch Language…** |
| Move | Drag and drop onto a folder, `Ctrl+X` → `Ctrl+V`, or right-click → **Move to…** |
| Duplicate | `Ctrl+C` → `Ctrl+V`, or right-click → **Duplicate to…** |
| Delete | `Delete` key or trash icon (moves to **Trash** below and can be restored) |
| Rename | `F2` or **Rename** in the preview top bar |
| Resume in terminal | Terminal icon or **Resume** button: opens a terminal in that folder and runs `claude --resume` |
| Copy resume command | **Copy Command** in the preview top bar, or right-click → **Copy Resume Command** |
| New conversation | `+` icon on any folder |
| Export | **Export** in the preview top bar, or right-click → **Export as Markdown…** |
| Pack all | `⋯` menu in Conversations title bar or right-click root folder → **Pack All Conversations Under Root…** |
| Pack subset | Right-click a folder, or select one or more conversations and right-click |
| Unpack archive | `⋯` menu → **Unpack Conversation Archive…** |
| Multi-select | `Ctrl` / `Shift` + click to move, duplicate, pack, or delete in bulk |
| Find conversation | Press `Ctrl+F` in the tree to filter by title, folder, or first prompt |
| Search contents | Press `Ctrl+Shift+F` in the tree to search across all conversations; press `Ctrl+F` inside a preview to search only the current conversation |

Each conversation and folder displays its total disk usage—including subagent logs, persisted tool outputs, and `/rewind` file checkpoints. Hover over a conversation for a breakdown; Trash also displays total space used.

Use the folder toggle button in the sidebar title bar to switch between **Show Only Folders with Conversations** and **Show All Folders** (handy for dragging sessions into folders that have no conversations yet).

## Searching Conversation Contents

Results appear in the **Search Results** view grouped by conversation. Click any snippet to scroll directly to that passage with matching terms highlighted.

- Searches across user prompts, assistant replies, thinking blocks, and tool inputs/outputs (excludes internal subagent sidechains).
- Space-separated words must all appear within the same conversation (case-insensitive). Wrap exact phrases in double quotes, e.g. `"round up"`.
- You can move, duplicate, pack, or delete conversations directly from search results, including with multi-select.

## Preventing Automatic Cleanup

Claude Code automatically deletes conversations that have not been updated within the retention period (30 days by default) without warning or a trash bin. Cleanup runs in the background roughly 10 minutes after Claude Code starts and checks file modification times, so resuming a conversation resets its timer.

- Conversations expiring within 7 days display **"Expires in Nd"**, along with a warning banner at the top of the tree.
- Retention applies across **all** folders. If a new setting would cause any existing conversations to be deleted, Chat Explorer counts them and asks for confirmation first.
- Click the warning banner or choose `⋯` → **Configure Retention Period…** to extend it (updates `cleanupPeriodDays` in `~/.claude/settings.json`).
- When retention is locked by system administrator policy (`managed-settings.json`), it cannot be changed here—pack important sessions to back them up.
- Per-project `.claude/settings.json` overrides for `cleanupPeriodDays` are not reflected in the tree indicator.

## What Move & Duplicate Do

Claude Code scopes sessions by working directory, so `claude --resume` only lists conversations belonging to your current directory.

- **Move**: Reassigns a conversation to another folder so you can resume it there. Your source code files are not moved; Claude Code automatically informs the model when the working directory has changed.
- **Duplicate**: Creates an independent copy with a new session ID so both branches can evolve separately.
- Only structural location metadata is rewritten (`cwd`, session ID, and attachment paths)—conversation messages remain untouched.
- Subagent transcripts and large tool output files are migrated together.
- **`/rewind` checkpoints**: If your source code remains in the original folder, a moved or duplicated session can rewind conversation turns but not source files. If you renamed or moved your project folder first and then moved the conversation to match, both conversation and code checkpoints remain rewindable.
- Folders whose non-ASCII names encode to the same slug (Claude Code replaces non-alphanumeric characters with `-`) share a storage directory in Claude Code; Chat Explorer separates them cleanly in the tree, though `claude --resume` in CLI will list sessions from both.

If a folder was renamed or deleted on disk, the tree marks it **Folder missing**. Move its conversations to the new folder to continue resuming them.

## Packing & Unpacking Archives

**Pack All Conversations Under Root…** bundles every conversation under the root directory into a single `.tar.gz` archive for backup or migration to another machine. You can also right-click a subfolder to pack only that subtree, or select specific conversations to pack just those (without project memory).

| Layout Option | When Unpacked | Project Memory |
|---|---|---|
| **Flatten folder structure** (Default) | Places all conversations into the single folder you choose | Excluded (merging memories from multiple folders would overwrite each other) |
| **Preserve folder structure** | Restores conversations into matching relative subfolders | Included (even for folders that only have project memory and no active sessions) |

**Unpack Conversation Archive…** verifies SHA-256 checksums for every file first, lets you pick a destination folder, and previews exact counts of new, updated, up-to-date, and conflicting sessions before writing anything.

- If a conversation with the same ID already exists locally with different content or in another folder, you can **Skip Conflicts** or **Save Conflicts as Copies**.
- Safe to run repeatedly (idempotent): identical sessions are left untouched while missing attachments are filled in; sessions that continued on the source machine (where local content is an exact prefix) are updated cleanly.
- Overly long destination paths (> 200 chars without an existing Claude project directory) are reported without blocking other conversations.
- When unpacking onto a machine with a different directory layout (Linux / POSIX paths), paths mentioned inside transcripts are rewritten to match; if the original root path still exists locally, message text is kept verbatim.
- Older conversations that would immediately exceed `cleanupPeriodDays` have their modification timestamps refreshed (preserving relative order) so Claude Code does not auto-delete them on launch.

Archives are bidirectionally compatible with [claude-chat-migrate](https://github.com/havefree456/claude-chat-migrate) (`pack` / `unpack`).

| Included in Archive | Excluded from Archive |
|---|---|
| Transcripts, subagent logs, large tool outputs | Login credentials & tokens |
| `/rewind` file checkpoints, tasks, plans | `~/.claude.json` project configs (trust state, allowed tools, MCP configs that may hold API keys) |
| Input history for those folders & pasted content cache | Global settings, Trash, and your source code files |

> Archives contain full conversation transcripts, which may include proprietary code or secrets. Files are created with `0600` owner-only permissions—delete archives after migration.

## Safety Mechanisms

- **Active sessions** cannot be moved, renamed, or deleted. Before launching `claude --resume`, Chat Explorer re-verifies live status so two processes do not write to the same session concurrently.
- **Possibly active sessions** (e.g., shared NFS home directories across multiple hosts, or an unclean exit) prompt for confirmation first.
- Moves write a complete, `fsync`ed copy at the destination before removing the original, and abort automatically if new messages are written mid-transfer.
- Existing conversations are never overwritten (except safe prefix fast-forwards during unpack, re-verified immediately prior to atomic replacement).

## Notes

- Deleted sessions reside in `~/.claude/chat-explorer-trash/` until you empty the Trash.
- Deleting a session does not scrub entries from `~/.claude/history.jsonl` (up-arrow input history).
- For destination paths longer than 200 characters, run `claude` in that directory and send one message first before moving or unpacking sessions there.
- Headless sessions run via `claude -p` or SDK are marked with a terminal icon; they do not appear in CLI `/resume` lists but can be resumed directly from Chat Explorer.

## Configuration

All visual, language, and command settings can be adjusted live via the **Settings** button in the top-right corner of any conversation preview, or in VS Code Settings (`Ctrl+,`):

| Setting | Description |
|---|---|
| `chatExplorer.language` | Display language across views, menus, preview, notifications, and Markdown exports: `en` (English, default) or `zh-TW` (Traditional Chinese). |
| `chatExplorer.copyCommandTemplate` | Command template copied by **Copy Command**. Default: `cd {path} && claude --resume {resume-number}`. Supported variables: `{path}` (folder path, auto-quoted), `{resume-number}` (session ID), `{claude}` (configured CLI command), `{branch}` (Git branch), `{title}` (conversation title). Example: `cd {path} && claude --model Opus5.5 --effort high --resume {resume-number}`. |
| `chatExplorer.preview.fontSize` | Base font size (`11`–`24` px, default `14`) scaled proportionally across conversation messages, header bar, settings popover, and Prompts panel. |
| `chatExplorer.preview.fontFamily` | Font family (CSS `font-family`) for the preview interface; leave empty to follow VS Code's UI font. |
| `chatExplorer.preview.colorTheme` | Preview color theme: `vscode` (follow VS Code), `claude-light`, `claude-dark`, `github-light`, `github-dark`, `nord`, `solarized-light`, or `terminal`. |
| `chatExplorer.preview.layoutStyle` | Conversation turn layout: `editorial` (Chapters, default), `bubbles` (Chat Bubbles), or `compact` (Compact Document). |
| `chatExplorer.preview.contentWidth` | Maximum width (`500`–`2400` px, default `920`) of the center conversation column; set `0` for `100%` full width. |
| `chatExplorer.preview.outlineWidth` | Width (`160`–`640` px, default `264`) of the right-side **Prompts** panel (can also be dragged directly). |
| `chatExplorer.claude.configDir` | Claude Code configuration directory. When empty, uses `CLAUDE_CONFIG_DIR` or `~/.claude`. |
| `chatExplorer.claude.command` | Command used to launch Claude Code in the terminal (default `claude`). |

## Supporting Other Tools

Currently supports Claude Code. Additional CLI tools (such as ChipAgents) can be plugged into the provider interface—see `docs/PROVIDER.md` in the repository.

## Development

```sh
npm test          # Run unit & integration tests (requires Node 20+)
npm run package   # Build .vsix package (fetches @vscode/vsce)
```
