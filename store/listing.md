# Chrome Web Store listing: Scrollback

Paste each block into the matching field of the developer dashboard.

## Item name (max 75)

Scrollback: Chat Exporter for Discord, No Token

## Summary (max 132)

Export Discord chats to TXT, Markdown, HTML, JSON or CSV. No token, no self-bot. It saves only what your Discord tab already loads.

## Category

Tools (alternative: Productivity)

## Language

English

## Description

Scrollback keeps a local copy of the Discord messages you open, so you can search them, export them and keep them.

Open source (MIT): https://github.com/crrapi/scrollback

It works by reading the message lists your Discord tab already downloads. It sends no requests to Discord of its own and never touches your login token. Everything stays in your browser.

NO TOKEN, NO SELF-BOT
Most Discord exporters ask you to paste your login token into a separate program, which then calls Discord's API directly. That is a self-bot, and Discord bans accounts for it. Scrollback never asks for your token and never calls the API. When it loads history, it scrolls the real chat in your tab, at a person's pace, so Discord's own client does the loading.

WHAT YOU CAN DO
• Download or copy a chat in Text, Markdown, HTML (with inline images, video and audio), JSON or CSV
• Load the last 7, 30 or 90 days, or the full history, with one click. Scrollback scrolls the chat for you and shows progress on the page
• Remembers gap-free stretches it already saved, so repeat exports finish instantly and only new messages get loaded
• Export every text channel in a server into one clean HTML (with table of contents), JSON, CSV, Markdown or Text file
• Keep replies, edits, embeds, forwarded messages, polls, stickers, reactions and who reacted
• Save images and videos from a chat into a tidy Downloads/Scrollback folder with a resumable queue
• Browse and search across every saved chat in the split-pane library, filter by server or custom dates, and back up or restore everything as JSON

PRIVATE BY DESIGN
• Open source at https://github.com/crrapi/scrollback
• No account, no server, no analytics, no remote code
• No login token, cookies or headers are read
• Data lives in your browser profile until you delete it

GOOD TO KNOW
• Works on discord.com, ptb.discord.com and canary.discord.com in the browser. It does not work in the Discord desktop app
• Discord attachment links expire after about a day, so save media soon after loading a chat
• Only export chats you have the right to keep. Respect the people in them and Discord's Terms of Service

Scrollback is not affiliated with or endorsed by Discord Inc.

## Single purpose (Privacy practices tab)

Scrollback saves Discord messages that the user opens in their own browser and lets the user export them as files or copy them.

## Permission justifications

storage: Saves user settings and a flag that records the one-time upgrade from the previous storage format.

unlimitedStorage: Saved chats can hold hundreds of thousands of messages. Without this, the browser would evict the user's archive when the default quota is reached.

downloads: Writes export files and, only when the user clicks "Save media", the images and videos from a chat into the user's Downloads folder.

Host permission (discord.com, ptb.discord.com, canary.discord.com): The content scripts read the message lists the Discord web app downloads and show job progress on the page. The extension runs on no other site.

Remote code: No. All code ships in the package. No eval, no remote scripts.

## Data usage disclosures

Tick: "Personally identifiable information" (author names and IDs inside messages), "Personal communications" (message content) and "Website content" (text, image links and attachments).

Certify all three:
• I do not sell or transfer user data to third parties, outside of the approved use cases
• I do not use or transfer user data for purposes that are unrelated to my item's single purpose
• I do not use or transfer user data to determine creditworthiness or for lending purposes

## Privacy policy URL

https://crrapi.xyz/scrollback/privacy/

## Assets

| Asset | File | Size |
|---|---|---|
| Store icon | store/icon-128.png (same as icons/128.png) | 128×128 |
| Screenshots | store/screenshots/*.png | 1280×800 |
| Small promo tile | store/promo-440x280.png | 440×280 |
| Marquee (optional) | store/marquee-1400x560.png | 1400×560 |
