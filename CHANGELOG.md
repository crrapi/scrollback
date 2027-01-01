# Changelog

## 2.2.0 (2027-01-01)

- Fixed: a history job could give up after a few seconds while Discord was still showing grey loading rows, then report the short file as "Saved". Jobs now tell "still loading" from "nothing older", wait, retry, and restart the message list if Discord's loader is stuck.
- Fixed: a job ran past its cutoff when a new message arrived while the tab was open.
- Fixed: a page that failed to save was still remembered as saved, which hid the hole for good.
- Fixed: opening another chat during a job made it scroll the wrong one. It now pauses and offers to go back.
- Fixed: a job started from a message link, or while viewing old messages, could miss the newest part.
- Fixed: files added to the media queue during a download could be dropped, and expired links counted as saved.
- Fixed: server jobs clicked voice channels. They are skipped now.
- Fixed: "Save media" in the library ignored a custom date range, and chat titles included the server name.
- New: an export with something missing says so at the top, has `-partial` in its name, and offers "Keep going" to finish it. Exports of saved chats list known gaps too.
- New: jobs handle rate limits, server errors and lost connections, and keep their pace in a background tab.
- New: messages that arrive during a job are usually picked up at the end, and the chat is left at the newest messages.
- UI: redesigned progress card with a real progress bar, light theme support and plain status messages. The popup shows the same progress, and the toolbar icon shows a percentage.

## 2.1.0 (2026-12-29)

- Fixed: server exports now produce a single valid HTML document (with a channel table of contents), proper multi-channel JSON, and CSV with channel columns instead of concatenating HTML docs or falling back to plain text.
- Fixed: "Copy" in the popup now uses the selected export format instead of always copying plain text.
- Fixed: media downloads use a persistent queue that survives service worker restarts and only marks files as saved after the download succeeds, with live progress and cancel support.
- Fixed: instant jobs now download a file consistently (and still save for "Copy last") and check the live DOM so messages received over WebSocket aren't skipped.
- Fixed: DM titles no longer double-prefix `@`, slow channel switches capture the real channel name, and the popup footer always shows total saved counts.
- New: captures forwarded messages (`message_snapshots`), polls, and attachment filenames/sizes; adds stickers/reaction-users parity across Markdown/CSV and `<video>`/`<audio>`/`avif` support in HTML exports.
- UI: refreshed popup with coverage badges, media file counts, and a compact chat/server scope switcher; rebuilt the Library as a split-pane viewer with global search across all chats, server filtering + bulk export, custom date ranges, rich message rendering, and "Load older" pagination.

## 2.0.1 (2026-11-03)

- New: Scrollback remembers which stretches of a chat it saved with no gaps. A 7d / 30d / 90d / All run that is already covered copies to the clipboard instantly, with no scrolling. When new messages arrived since last time, it loads only that gap and stops. Server jobs skip channels that are already covered. Backups keep this information.
- Fixed: a history job that started with the chat already scrolled to the top could end early without loading older messages. Most visible on slower machines.
- Fixed: history and server jobs could stall when the Discord tab was in the background, because Chrome fires few scroll events there.
- Store name is now "Scrollback: Chat Exporter for Discord, No Token", and the listing and README explain why it needs no token.

## 2.0.0 (2026-10-30)

Renamed to Scrollback and rebuilt for the Chrome Web Store.

- Storage moved from one `chrome.storage` blob per channel to IndexedDB, so big chats no longer rewrite the whole channel on every page. v1 data migrates on first run.
- Tap runs as a MAIN-world content script from the manifest. No injected `<script>` tag, no page globals, no console logging.
- Fixed: message links (`/channels/g/c/m`) were read as the channel ID.
- Fixed: XHR responses with `responseType: "json"` were dropped.
- Fixed: jobs could stop early when saved history had gaps. Stop rules now use only what the current page load saw.
- Fixed: HTML export allowed `javascript:` links from embeds.
- Jobs detect the true start of a chat and support full history ("All") and 7 days.
- New exports: Markdown and CSV (formula-safe). HTML export now has day headers, inline images and dark mode.
- New library page: browse and search all chats, export by range, back up and restore, delete one or all.
- New settings: default format, local or UTC time, gentle scroll speed.
- Media saving is paced and goes to `Downloads/Scrollback/<chat>/`.
- Payloads from the page are validated and trimmed before storage.
- Dropped the `tabs` permission.
- Supports ptb and canary.

## 1.2.0

Last personal build (passive tap, 30/60/90d jobs, server job, reaction users, image saving).
