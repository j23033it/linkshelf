import { TARGETS, LOCAL_PERMISSION, connection, validToken } from './core.js';
import { localize, s } from './strings.js';
localize();
const form = document.getElementById('settings'), target = document.getElementById('target');
const token = document.getElementById('token'), button = document.getElementById('save'), status = document.getElementById('result');
let settings, previousTarget;
function showTarget() {
  document.getElementById('origin').textContent = TARGETS[target.value];
  document.getElementById('app-settings').href = `${TARGETS[target.value]}/settings`;
  token.value = settings[`${target.value}Token`] ?? '';
  status.textContent = '';
}
try {
  settings = await chrome.storage.local.get(['target', 'productionToken', 'localToken']);
  target.value = connection(settings)?.target ?? 'production';
  previousTarget = target.value;
  showTarget();
  target.disabled = token.disabled = button.disabled = false;
} catch { status.textContent = s('extension_error'); }
target.addEventListener('change', () => {
  settings[`${previousTarget}Token`] = token.value;
  previousTarget = target.value;
  showTarget();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  const value = token.value.trim(), selected = target.value;
  if (value && !validToken(value)) { status.textContent = s('invalid_token'); return; }
  target.disabled = token.disabled = button.disabled = true;
  try {
    // Request in the user gesture, before any other await; never on popup/shortcut save.
    if (selected === 'local' && value && !await chrome.permissions.request({ origins: [LOCAL_PERMISSION] })) {
      status.textContent = s('permission_required'); return;
    }
    await chrome.storage.local.set({ target: selected, [`${selected}Token`]: value });
    settings[`${selected}Token`] = value;
    token.value = value;
    status.textContent = s('settingsSaved');
  } catch { status.textContent = s('extension_error'); }
  finally { target.disabled = token.disabled = button.disabled = false; }
});
