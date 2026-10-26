// Local-only UI fixtures. The actual HTML/JS modules run with mock Chrome APIs;
// no token is persisted, no ingest request/AI is made, no extension is installed.
import popupHtml from '../extension/popup.html?raw';
import optionsHtml from '../extension/options.html?raw';
const catalog = await (await fetch('/extension/_locales/ja/messages.json')).json();
const fixtureToken = 't'.repeat(43);
const checks = [];
const check = (condition, label) => { if (!condition) throw new Error(label); checks.push(label); };
const until = async predicate => {
  for (let n = 0; n < 200; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('fixture timeout');
};
async function screen(name, state = 'success') {
  const frame = document.getElementById(name);
  const html = name === 'popup' ? popupHtml : optionsHtml;
  const loaded = new Promise(resolve => { frame.onload = resolve; });
  // Insert before actual module scripts. Sources/CSS remain the unmodified extension files.
  frame.srcdoc = html.replace('<head>', '<head><base href="/extension/">').replace('<main>', `<main><script>
    const catalog = ${JSON.stringify(catalog)};
    const records = {};
    const calls = [];
    window.fixture = { records, calls, state: ${JSON.stringify(state)} };
    window.chrome = {
      i18n: { getMessage(key, values = []) {
        const entry = catalog[key];
        return entry.message.replace(/\\$([a-z_]+)\\$/gi, (_, name) => {
          const index = Number(entry.placeholders[name.toLowerCase()].content.slice(1)) - 1;
          return values[index] ?? '';
        });
      } },
      storage: { local: { async get() { return { ...records }; }, async set(value) { Object.assign(records, value); calls.push('storage'); } } },
      permissions: { async request() { calls.push('permission'); return window.fixture.grant !== false; } },
      runtime: { async openOptionsPage() { calls.push('options'); }, async sendMessage() {
        const state = window.fixture.state;
        if (state === 'missing') return { state: 'error', reason: 'missing_token' };
        if (state === 'http') return { state: 'error', reason: 'http_error', status: 503 };
        return { state, id: 'fixture-item', origin: 'http://localhost:5173' };
      } },
    };
  <\/script>`);
  await loaded;
  await until(() => frame.contentDocument?.getElementById(name === 'popup' ? 'result' : 'save')
    && (name === 'popup' ? frame.contentDocument.getElementById('result').getAttribute('aria-busy') === 'false'
      : !frame.contentDocument.getElementById('save').disabled));
  return { doc: frame.contentDocument, win: frame.contentWindow };
}
try {
  let { doc } = await screen('popup');
  check(doc.getElementById('result').textContent === '保存しました', 'popup success');
  ({ doc } = await screen('popup', 'duplicate'));
  check(doc.getElementById('result').textContent === '保存済みです', 'popup duplicate');
  check(doc.getElementById('item').href === 'http://localhost:5173/items/fixture-item' && !doc.getElementById('item').hidden, 'duplicate link');
  ({ doc } = await screen('popup', 'missing'));
  check(doc.getElementById('result').textContent.includes('トークンが未設定'), 'missing token guidance');
  doc.getElementById('options').click();
  check(document.getElementById('popup').contentWindow.fixture.calls.includes('options'), 'open options');
  ({ doc } = await screen('popup', 'http'));
  check(doc.getElementById('result').textContent === '失敗：サーバーが HTTP 503 を返しました。', 'localized failure placeholders');
  const options = await screen('options');
  doc = options.doc;
  check(doc.querySelector('h1').textContent === 'linkshelf の設定', 'options heading');
  check(doc.getElementById('token-warning').textContent.includes('平文'), 'plaintext warning');
  const target = doc.getElementById('target'), input = doc.getElementById('token');
  input.value = fixtureToken;
  doc.getElementById('save').click();
  await until(() => doc.getElementById('result').textContent === '設定を保存しました。');
  check(options.win.fixture.records.productionToken === fixtureToken && !options.win.fixture.calls.includes('permission'), 'production save needs no optional grant');
  target.value = 'local'; target.dispatchEvent(new Event('change'));
  check(input.value === '' && doc.getElementById('app-settings').href === 'http://localhost:5173/settings', 'local token separation');
  input.value = 'l'.repeat(43);
  doc.getElementById('save').click();
  await until(() => !doc.getElementById('save').disabled);
  check(options.win.fixture.calls.at(-2) === 'permission' && options.win.fixture.calls.at(-1) === 'storage', 'permission before local save');
  check(options.win.fixture.records.localToken === input.value && options.win.fixture.records.productionToken === fixtureToken, 'separate tokens persisted');
  options.win.fixture.grant = false;
  doc.getElementById('save').click();
  await until(() => !doc.getElementById('save').disabled);
  check(doc.getElementById('result').textContent.includes('接続権限がありません'), 'denied permission');
  check(options.win.fixture.calls.at(-1) === 'permission', 'denied permission does not save');
  input.value = 'bad'; doc.getElementById('save').click();
  check(doc.getElementById('result').textContent.includes('形式が正しくありません'), 'invalid token');
  const permissionCalls = options.win.fixture.calls.filter(call => call === 'permission').length;
  input.value = ''; doc.getElementById('save').click();
  await until(() => !doc.getElementById('save').disabled);
  check(options.win.fixture.records.localToken === '', 'delete local token');
  check(options.win.fixture.calls.filter(call => call === 'permission').length === permissionCalls, 'deletion needs no permission');
  ({ doc } = await screen('popup', 'duplicate'));
  // Leave reviewable, non-secret UI fixture results visible.
  document.getElementById('regression').textContent = `PASS: ${checks.length} checks — ${checks.join(', ')}`;
} catch (error) { document.getElementById('regression').textContent = `FAIL: ${error.message}`; }
