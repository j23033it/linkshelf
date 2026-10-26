import { connection, createBadgePresenter, failure, saveCurrentTab, singleFlight } from './core.js';
import { s, resultText } from './strings.js';

const showBadge = createBadgePresenter({ write: async (badge, title) => {
  await chrome.action.setBadgeBackgroundColor({ color: badge.color });
  await chrome.action.setBadgeText({ text: badge.textKey ? s(badge.textKey) : '' });
  await chrome.action.setTitle({ title: title || s('saveCommand') });
} });

const saveTarget = singleFlight(async (settings, url) => {
  // A badge failure must never turn a confirmed save into a reported save failure.
  void showBadge('pending', s('saving')).catch(() => {});
  let result;
  try {
    result = await saveCurrentTab({
      readSettings: async () => settings,
      currentTab: async () => ({ url }),
      hasPermission: origin => chrome.permissions.contains({ origins: [origin] }),
      fetcher: fetch,
    });
  } catch { result = failure('extension_error'); }
  void showBadge(result.state, resultText(result)).catch(() => {});
  return result;
});

async function save() {
  let result;
  try {
    // Capture both at invocation, before joining any existing save or awaiting permission.
    const [settings, tabs] = await Promise.all([
      chrome.storage.local.get(['target', 'productionToken', 'localToken']),
      chrome.tabs.query({ active: true, currentWindow: true }),
    ]);
    const url = tabs[0]?.url;
    const config = connection(settings);
    const key = JSON.stringify([url, config?.origin, config?.token]);
    result = await saveTarget(key, settings, url);
    if (result.reason !== 'busy') return result;
  } catch { result = failure('extension_error'); }
  void showBadge(result.state, resultText(result)).catch(() => {});
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html') || message?.type !== 'save') return;
  void save().then(respond);
  return true;
});
chrome.commands.onCommand.addListener(command => {
  if (command === 'save-current-tab') void save();
});

// No content script, remote script, periodic request, automatic retry or AI request.
