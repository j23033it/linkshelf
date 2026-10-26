import { failure, TARGETS } from './core.js';
import { localize, resultText } from './strings.js';
localize();
document.getElementById('options').addEventListener('click', () => { void chrome.runtime.openOptionsPage(); });
const status = document.getElementById('result');
try {
  const result = await chrome.runtime.sendMessage({ type: 'save' });
  if (!result || !['success', 'duplicate', 'error'].includes(result.state)) throw new Error();
  status.textContent = resultText(result);
  if (result.state === 'duplicate' && Object.values(TARGETS).includes(result.origin)) {
    const link = document.getElementById('item');
    link.href = `${result.origin}/items/${encodeURIComponent(result.id)}`;
    link.hidden = false;
  }
} catch { status.textContent = resultText(failure('extension_error')); }
finally { status.setAttribute('aria-busy', 'false'); }
