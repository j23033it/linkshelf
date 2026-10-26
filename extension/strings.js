// All visible wording, including manifest descriptions, lives in this one catalog.
export const s = (key, ...values) => chrome.i18n.getMessage(key, values.map(String));
export function localize() {
  document.querySelectorAll('[data-i18n]').forEach(element => { element.textContent = s(element.dataset.i18n); });
  document.title = s(document.body.dataset.title);
}
export function resultText(result) {
  return result.state === 'error' ? s('failure', s(result.reason, result.status ?? '')) : s(result.state);
}
