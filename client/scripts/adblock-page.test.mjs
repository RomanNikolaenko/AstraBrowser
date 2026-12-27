import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';

const script = readFileSync(new URL('../../server/src/adblock-page.js', import.meta.url), 'utf8');

function setup(classes, action) {
  const dom = new JSDOM(`<div id="target" class="${classes}"></div>`, {
    url: 'https://example.test/',
    runScripts: 'outside-only',
  });
  const queue = [];
  const { window } = dom;
  window.setTimeout = (callback) => queue.push(callback);
  const invoke = window.eval(`(${script})`);
  // Скриптлетів у цих правилах немає — їх запуск нічого не робить.
  invoke('example.test', [], [{ selector: [{ type: 'css-selector', arg: '#target' }], action }], () => undefined);
  const tick = async () => {
    // MutationObserver доставляє свої записи в microtask, до наступного таймера сторінки.
    await Promise.resolve();
    const callback = queue.shift();
    callback?.();
    await Promise.resolve();
  };
  return { dom, target: window.document.querySelector('#target'), queue, tick };
}

test('class-removal rules settle after their own mutation, then handle a class added again', async () => {
  const { dom, target, queue, tick } = setup('scroll-lock keep', { type: 'remove-class', arg: 'scroll-lock|missing' });
  try {
    await tick();
    assert.equal(target.className, 'keep');
    await tick();
    assert.equal(queue.length, 0, 'a no-op class removal must not keep the observer running');

    target.classList.add('scroll-lock');
    await tick();
    assert.equal(target.className, 'keep', 'a later site mutation must still be corrected');
    await tick();
    assert.equal(queue.length, 0);
  } finally {
    dom.window.close();
  }
});

test('a rule matching an element without the unwanted class does not mutate it', async () => {
  const { dom, target, queue, tick } = setup('keep', { type: 'remove-class', arg: 'missing' });
  try {
    let mutations = 0;
    const observer = new dom.window.MutationObserver((records) => (mutations += records.length));
    observer.observe(target, { attributes: true });
    await tick();
    assert.equal(target.className, 'keep');
    assert.equal(mutations, 0);
    assert.equal(queue.length, 0);
  } finally {
    dom.window.close();
  }
});

test('a second copy of the script in the same document does nothing, and the site sees no trace of the first', async () => {
  // Перехід у новій вкладці: WebView2 буває, що запускає обидва скрипти — доданий при створенні й на початку переходу.
  const open = () => new JSDOM('<div id="target"></div>', { url: 'https://example.test/', runScripts: 'outside-only' });
  const [first, next] = [open(), open()];
  try {
    let runs = 0;
    const invoke = (dom, mark) => dom.window.eval(`(${script})`)('example.test', [], [], () => (runs += 1), mark);
    const names = () => Reflect.ownKeys(first.window).length + Reflect.ownKeys(first.window.document).length;
    const before = names();
    invoke(first, 'mark-1');
    invoke(first, 'mark-1');
    assert.equal(runs, 1, 'scriptlets patch the page once per document');
    assert.equal(names(), before);

    invoke(next, 'mark-1');
    assert.equal(runs, 2, 'the next document gets its own run');
  } finally {
    first.window.close();
    next.window.close();
  }
});

test('YouTube: a video opened from another page that ends in an error is reloaded once, a real error is left alone', () => {
  // `start` — адреса, з якої відкрився документ; далі YouTube переходить на відео сам, без перезавантаження.
  const reloads = ({ start, status = 'OK', played = 0, online = true, error = 'Сталася помилка' }) => {
    let reloaded = 0;
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (problem) => (reloaded += /navigation/i.test(problem.message) ? 1 : 0));
    const dom = new JSDOM(`<div id="movie_player"><div class="ytp-error">${error}</div></div>`, {
      url: `https://www.youtube.com${start}`,
      runScripts: 'outside-only',
      virtualConsole,
    });
    const { window } = dom;
    const checks = [];
    window.setInterval = (callback) => checks.push(callback);
    Object.defineProperty(window.navigator, 'onLine', { value: online });
    const player = window.document.getElementById('movie_player');
    player.getPlayerResponse = () => ({ playabilityStatus: { status } });
    player.getCurrentTime = () => played;
    window.eval(`(${script})`)('www.youtube.com', [], [], () => undefined, 'mark');
    window.history.pushState(null, '', '/watch?v=new');
    checks.forEach((check) => check());
    checks.forEach((check) => check());
    window.close();
    return reloaded;
  };
  assert.equal(reloads({ start: '/' }), 1);
  assert.equal(reloads({ start: '/watch?v=old' }), 1);
  assert.equal(reloads({ start: '/watch?v=new' }), 0, 'the page was already loaded for this video: no endless reloads');
  assert.equal(reloads({ start: '/', status: 'UNPLAYABLE' }), 0, 'a removed or private video');
  assert.equal(reloads({ start: '/', played: 12 }), 0, 'it was playing: the position would be lost');
  assert.equal(reloads({ start: '/', online: false }), 0);
  assert.equal(reloads({ start: '/', error: '' }), 0);
});
