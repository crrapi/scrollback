/* welcome.js — detects open Discord tabs and helps the user start capturing in one click. */

const $ = (id) => document.getElementById(id);
const openLib = () => chrome.runtime.openOptionsPage();

$('openLib').onclick = openLib;
$('goLib').onclick = openLib;

async function init() {
  const primary = $('primaryCta');
  const secondary = $('secondaryCta');
  const note = $('tabNote');

  let discordTabs = [];
  try {
    discordTabs = await chrome.tabs.query({
      url: ['https://discord.com/*', 'https://ptb.discord.com/*', 'https://canary.discord.com/*']
    });
  } catch (e) {}

  if (discordTabs.length) {
    const target = discordTabs[0];
    primary.textContent = 'Reload and open your Discord tab';
    primary.onclick = async () => {
      await chrome.tabs.reload(target.id);
      await chrome.tabs.update(target.id, { active: true });
      if (target.windowId != null) {
        try { await chrome.windows.update(target.windowId, { focused: true }); } catch (e) {}
      }
    };
    secondary.hidden = false;
    secondary.onclick = () => chrome.tabs.create({ url: 'https://discord.com/channels/@me' });
    note.textContent = `Found ${discordTabs.length === 1 ? 'an open Discord tab' : discordTabs.length + ' open Discord tabs'}. Reloading once connects Scrollback immediately.`;
    note.hidden = false;
  } else {
    primary.textContent = 'Open Discord';
    primary.onclick = () => chrome.tabs.create({ url: 'https://discord.com/channels/@me' });
  }
}

init();
