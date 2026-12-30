// Runs the real Slides server (Code.ts) and sidebar (Sidebar.ts) against a simulated
// presentation in which reads can lag behind committed writes.
//
// NOTE: the lag is a MODEL inferred from production logs, not documented Google behaviour.
// Every google.script.run call is a separate execution. In the logs a rescan re-found an
// equation whose text box the previous execution had already removed. Here each execution
// reads the newest snapshot at least `lagMs` old, and its writes are replayed by object ID
// on the latest state when it finishes. Time is virtual, so tests do not sleep.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.join(__dirname, '../..');

const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const commonSource = ['Common/Unicode.ts', 'Common/Code.ts'].map(f => compile(read(f))).join('\n');

const RPC_MS = { replaceEquations: 1000, clientRenderComplete: 1500, clientRenderFailed: 1500 };
const RENDER_MS = 500;
const clone = value => JSON.parse(JSON.stringify(value));

// Apply one recorded write to a state. Writes to a deleted element are dropped.
function applyOp(state, op) {
  if (op.type === 'insertImage') { state.images.push({ id: op.id, title: '' }); return; }
  if (op.type === 'setTitle') {
    const image = state.images.find(i => i.id === op.id);
    if (image) image.title = op.title;
    return;
  }
  const box = state.boxes.find(b => b.id === op.box);
  if (!box) return;
  if (op.type === 'removeBox') { state.boxes.splice(state.boxes.indexOf(box), 1); return; }
  const text = box.cells[op.cell];
  if (op.type === 'delete') box.cells[op.cell] = text.slice(0, op.start) + text.slice(op.end);
  if (op.type === 'insert') box.cells[op.cell] = text.slice(0, op.start) + op.text + text.slice(op.start);
}

function createDeck({
  boxes, lagMs = 0, renderer = 'auto', delimiter = '$$', edits = [], failMathJax = () => false,
  slidesSource = read('Slides/Code.ts'), sidebarSource = read('Slides/Sidebar.ts'),
}) {
  // A box is { id, text } or a one-row table { id, cells: [...] }.
  const initial = { images: [], boxes: boxes.map(b => ({ id: b.id, table: !!b.cells, cells: b.cells || [b.text] })) };
  const history = [{ time: -Infinity, state: initial }];
  const latest = () => history[history.length - 1].state;
  let now = 0;
  let imageId = 0;
  let timerId = 0;
  const timers = [];
  const calls = [];
  const warnings = [];
  const unexpectedErrors = [];

  const schedule = (fn, ms = 0) => { timers.push({ id: ++timerId, at: now + ms, fn }); return timerId; };
  const commit = ops => {
    const state = clone(latest());
    ops.forEach(op => (typeof op === 'function' ? op(state) : applyOp(state, op)));
    history.push({ time: now, state });
  };
  edits.forEach(({ at, edit }) => schedule(() => commit([edit]), at));

  // One Apps Script execution: a snapshot plus the writes it makes.
  function execute(name, args) {
    const visible = history.filter(h => h.time <= now - lagMs).pop() || history[0];
    const view = clone(visible.state);
    const ops = [];
    const write = op => { applyOp(view, op); ops.push(op); };

    const style = { getFontSize: () => 18, getFontFamily: () => null, getForegroundColor: () => null, getBackgroundColor: () => null };
    const enums = { getParagraphAlignment: () => 'START' };
    function range(box, cell, start = 0, end) {
      // NOTE: like Slides, a text body always ends in a newline that cannot be deleted.
      const rendered = () => (box.cells[cell] + '\n');
      const stop = () => (end === undefined ? rendered().length : end);
      return {
        asRenderedString: () => rendered().slice(start, stop()),
        getLength: () => stop() - start,
        getRange: (a, b) => {
          if (a < 0 || b > stop() - start || a > b) throw new Error('Invalid text range');
          return range(box, cell, start + a, start + b);
        },
        getTextStyle: () => style,
        getParagraphs: () => [{ getRange: () => ({ getParagraphStyle: () => enums }) }],
        getStartIndex: () => start, getEndIndex: stop,
        clear: () => write({ type: 'delete', box: box.id, cell, start, end: Math.min(stop(), box.cells[cell].length) }),
        insertText: (offset, text) => write({ type: 'insert', box: box.id, cell, start: start + offset, text }),
      };
    }
    const geometry = { getLeft: () => 0, getTop: () => 0, getWidth: () => 600, getHeight: () => 100 };
    const common = { getContentAlignment: () => 'TOP', getFill: () => ({ isVisible: () => false }) };
    function element(box) {
      if (box.table) {
        const table = { ...geometry, getObjectId: () => box.id, getPageElementType: () => 'TABLE', asTable: () => table,
          getNumRows: () => 1, getNumColumns: () => box.cells.length,
          getRow: () => ({ getMinimumHeight: () => 20 }), getColumn: () => ({ getWidth: () => 200 }),
          getCell: (_row, column) => ({ ...common, getText: () => range(box, column), getMergeState: () => 'NORMAL',
            getRowIndex: () => 0, getColumnIndex: () => column, getParentTable: () => table,
            getParentRow: () => ({ getMinimumHeight: () => 20 }), getParentColumn: () => ({ getWidth: () => 200 }) }) };
        return table;
      }
      const shape = { ...geometry, ...common, getObjectId: () => box.id, getPageElementType: () => 'SHAPE',
        asShape: () => shape, getShapeType: () => 'TEXT_BOX', getText: () => range(box, 0),
        remove: () => write({ type: 'removeBox', box: box.id }) };
      return shape;
    }
    const slide = {
      getObjectId: () => 'slide',
      getPageElements: () => view.boxes.map(element),
      insertImage() {
        const id = ++imageId;
        write({ type: 'insertImage', id });
        const size = { w: 100, h: 30 };
        return { getWidth: () => size.w, getHeight: () => size.h, setWidth(w) { size.w = w; }, setHeight(h) { size.h = h; },
          setLeft() {}, setTop() {}, setTitle: title => write({ type: 'setTitle', id, title }) };
      },
    };
    const prefs = {};
    const services = {
      PropertiesService: { getUserProperties: () => ({ setProperty(k, v) { prefs[k] = v; }, getProperty: k => prefs[k] || null }) },
      Utilities: { sleep() {}, base64Decode: v => v, newBlob: v => ({ getDataAsString: () => String(v) }) },
      UrlFetchApp: { fetch: () => ({ getBlob: () => ({ getDataAsString: () => 'image' }), getContentText: () => '{}' }) },
      console: { log() {}, warn: (...a) => warnings.push(a.join(' ')), error: (...a) => unexpectedErrors.push(a.join(' ')) },
      escape, unescape,
    };
    const library = vm.createContext({ ...services });
    vm.runInContext(commonSource, library);
    for (const key of ['capableRenderers', 'rendererIds']) library[key] = vm.runInContext(key, library);
    const runtime = vm.createContext({ ...services, Common: library, SlidesApp: {
      getActivePresentation: () => ({ getSlides: () => [slide], getPageWidth: () => 720, getPageHeight: () => 405 }),
      PageElementType: { SHAPE: 'SHAPE', TABLE: 'TABLE', GROUP: 'GROUP' }, ShapeType: { TEXT_BOX: 'TEXT_BOX' },
      CellMergeState: { MERGED: 'MERGED' }, ParagraphAlignment: { END: 'END', CENTER: 'CENTER' },
      ContentAlignment: { TOP: 'TOP', BOTTOM: 'BOTTOM' }, ColorType: { RGB: 'RGB' },
    } });
    vm.runInContext(slidesCode, runtime, { filename: 'Slides/Code.ts' });
    const result = runtime[name](...clone(args));
    return { ops, result: result === undefined ? undefined : clone(result) };
  }
  const slidesCode = compile(slidesSource);

  // google.script.run: every call is an independent, asynchronous execution.
  function runner(handlers = {}) {
    const api = {
      withSuccessHandler: success => runner({ ...handlers, success }),
      withFailureHandler: failure => runner({ ...handlers, failure }),
      withUserObject: user => runner({ ...handlers, user }),
      logMathJaxClientError() {},
    };
    for (const name of Object.keys(RPC_MS)) {
      api[name] = (...args) => {
        let outcome;
        try { outcome = execute(name, args); } catch (error) { outcome = { error }; }
        const call = { name, at: now, found: outcome.result?.clientEquations?.length };
        calls.push(call);
        schedule(() => {
          if (outcome.error) { unexpectedErrors.push(String(outcome.error)); handlers.failure?.(outcome.error, handlers.user); return; }
          if (outcome.ops.length) commit(outcome.ops);
          handlers.success?.(outcome.result, handlers.user);
        }, RPC_MS[name]);
      };
    }
    return api;
  }

  const ui = { status: '', error: null };
  const $ = selector => ({
    ready() {}, click() {}, keydown() {}, remove() {}, val: () => '', prop() {},
    html(value) { if (selector === '#loading') ui.status = value; return this; },
    text() { return this; }, after(value) { ui.error = value; },
  });
  const sidebar = vm.createContext({
    $, google: { script: { run: runner() } }, console: { log() {}, error() {}, warn() {} },
    window: { location: { href: '' } }, navigator: { userAgent: 'test' },
    document: { createElement: () => ({ getContext: () => null }) },
    setInterval: () => 1, clearInterval() {}, setTimeout: schedule,
    clearTimeout: id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
    MATHJAX_CONCURRENCY_LIMIT: 4,
    mapWithConcurrency: (items, _limit, fn) => Promise.all(items.map(fn)),
    blobToB64: async blob => blob,
    renderEquationPngWithMathJax: options => new Promise((resolve, reject) => schedule(() =>
      failMathJax(options.equation) ? reject(new Error('MathJax failed')) : resolve('png'), RENDER_MS)),
  });
  vm.runInContext(compile(sidebarSource), sidebar, { filename: 'Slides/Sidebar.ts' });
  sidebar.getCurrentSettings = () => ({ sizeRaw: 'smart', delimiter, renderer });
  sidebar.showError = (message, status) => { ui.error = message; ui.status = status; };

  return {
    calls, warnings, unexpectedErrors, ui,
    // Click "Render" and run virtual time until nothing is pending.
    async render() {
      const button = { disabled: false };
      sidebar.insertText.call(button);
      for (let step = 0; step < 300; step++) {
        await new Promise(setImmediate); // let the sidebar's promise chains settle
        if (!timers.length) {
          ui.buttonEnabled = !button.disabled;
          return;
        }
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const timer = timers.shift();
        now = timer.at;
        timer.fn();
      }
      throw new Error('Render never finished: the sidebar is looping.');
    },
    images: () => latest().images.map(i => {
      const url = i.title ? JSON.parse(i.title).origURL : '';
      return decodeURIComponent(url.replace(/^.*?(?:latex|input)=/, '').replace(/#\d+$/, ''));
    }),
    text: id => { const b = latest().boxes.find(x => x.id === id); return b ? (b.table ? b.cells : b.cells[0]) : null; },
  };
}
module.exports = { createDeck, read };
