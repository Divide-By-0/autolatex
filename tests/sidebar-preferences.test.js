const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { compileScript } = require('./helpers/compile-script');
const root = path.join(__dirname, '..');

function loadCommon(saved) {
  const common = vm.createContext({ console: { log() {} },
    PropertiesService: { getUserProperties: () => ({
      getProperty: key => (key in saved ? saved[key] : null), setProperty: (key, value) => { saved[key] = String(value); },
    }) } });
  vm.runInContext(['Common/Unicode.ts', 'Common/Code.ts'].map(f => compileScript(path.join(root, f))).join('\n'), common);
  return common;
}

// Run the real loadPreferences against <select> doubles built from the shipped HTML. Like
// jQuery, setting a value that has no matching option leaves the select blank.
function openSidebar(app, prefs) {
  const html = fs.readFileSync(path.join(root, app, 'Sidebar.html'), 'utf8');
  const selects = {};
  for (const id of ['size', 'delimit', 'renderer']) {
    const body = html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))[1];
    selects[id] = { options: [...body.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]) };
  }
  let customSize;
  const $ = selector => {
    const [, id, options] = /^#([\w-]+)( option)?$/.exec(selector) || [];
    const element = { ready() {}, click() {}, keydown() {}, prop() { return element; }, show() {}, hide() {}, html() { return element; }, text() { return element; },
      toggleClass() { return element; }, addClass() { return element; }, removeClass() { return element; }, attr() { return element; }, css() { return element; },
      toArray: () => (options ? selects[id].options.map(value => ({ value })) : []),
      val(value) {
        if (selects[id]) selects[id].value = selects[id].options.includes(value) ? value : null;
        if (id === 'custom-size') customSize = value;
        return element;
      } };
    return element;
  };
  const sidebar = vm.createContext({ $, console, window: { addEventListener() {} }, setInterval() {}, clearInterval() {},
    document: { createElement: () => ({ getContext: () => null }), querySelectorAll: () => [] } });
  vm.runInContext(compileScript(path.join(root, app, 'Sidebar.ts')), sidebar);
  sidebar.loadPreferences(JSON.parse(JSON.stringify(prefs)));
  return { size: selects.size.value, delimiter: selects.delimit.value, renderer: selects.renderer.value, customSize };
}

for (const app of ['Docs', 'Slides', 'Sheets']) {
  for (const renderer of ['auto', 'codecogs', 'texrendr', 'mathjax']) {
    if (app === 'Sheets' && !fs.readFileSync(path.join(root, 'Sheets/Sidebar.html'), 'utf8').includes(`value="${renderer}"`)) continue;
    test(`${app} reopens with the settings last used (${renderer})`, () => {
      const saved = {};
      loadCommon(saved).savePrefs('inline', '$', renderer);
      for (let open = 1; open <= 2; open++) {
        assert.deepEqual(openSidebar(app, loadCommon(saved).getPrefs()),
          { size: 'inline', delimiter: '$', renderer, customSize: undefined }, `open ${open}`);
      }
    });
  }

  test(`${app} restores a custom size`, () => {
    const saved = {};
    loadCommon(saved).savePrefs('17', '$$', 'auto');
    const opened = openSidebar(app, loadCommon(saved).getPrefs());
    assert.equal(opened.size, 'custom');
    assert.equal(opened.customSize, '17');
  });

  test(`${app} shows the defaults, not blank boxes, when nothing valid is saved`, () => {
    for (const saved of [{}, { size: 'null', delim: 'gone', renderer: 'sciweavers' }, { size: '', delim: '' }]) {
      assert.deepEqual(openSidebar(app, loadCommon(saved).getPrefs()),
        { size: 'smart', delimiter: '$$', renderer: 'auto', customSize: undefined });
    }
  });

  // The selector no longer has a sciweavers <option>, so a saved value must be mapped to a real
  // one - otherwise jQuery .val() leaves the box blank and posts the dead choice back. Passed
  // straight to the sidebar because older Common versions can still return it.
  test(`${app} maps a retired renderer to Automatic`, () => {
    assert.equal(openSidebar(app, { size: 'smart', delim: '$$', renderer: 'sciweavers' }).renderer, 'auto');
  });
}

test('a Codecogs value saved before the marker existed still moves to Automatic once', () => {
  const saved = { size: 'smart', delim: '$$', renderer: 'codecogs' };
  assert.equal(loadCommon(saved).getPrefs().renderer, 'auto');
  assert.equal(saved.renderer, 'auto');
  loadCommon(saved).savePrefs('smart', '$$', 'codecogs');
  assert.equal(loadCommon(saved).getPrefs().renderer, 'codecogs');
});
