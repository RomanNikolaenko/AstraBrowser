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

test('YouTube: a video opened from another page that ends in a player error is reloaded once', () => {
  // `start` — адреса, з якої відкрився документ; далі YouTube переходить на відео сам, без перезавантаження.
  const reloads = ({
    start,
    response = { playabilityStatus: { status: 'OK' } },
    played = 0,
    online = true,
    error = 'Сталася помилка',
  }) => {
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
    player.getPlayerResponse = () => response;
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
  // Запит плеєра не вдався: відповіді, а отже і стану, немає взагалі.
  assert.equal(reloads({ start: '/@channel', response: {} }), 1);
  assert.equal(reloads({ start: '/@channel', response: null }), 1);
  assert.equal(reloads({ start: '/watch?v=new' }), 0, 'the page was already loaded for this video: no endless reloads');
  assert.equal(reloads({ start: '/', played: 12 }), 0, 'it was playing: the position would be lost');
  assert.equal(reloads({ start: '/', online: false }), 0);
  // Видалене чи приватне відео YouTube показує іншим екраном, без .ytp-error.
  assert.equal(reloads({ start: '/', error: '' }), 0);
});

test('YouTube: the first request for a video already asks for an answer without ads', () => {
  // `logo-type` має кожен: у звичайних користувачів — YOUTUBE_LOGO.
  const sent = (host, body, logo = ' logo-type="YOUTUBE_LOGO"') => {
    const { window } = new JSDOM(`<div id="masthead"${logo}></div>`, { url: `https://${host}/`, runScripts: 'outside-only' });
    window.CSSStyleSheet.prototype.replaceSync ??= () => undefined;
    window.setInterval = () => 0;
    window.eval(`(${script})`)(host, [], [], () => undefined, 'mark');
    window.body = body;
    return JSON.parse(window.eval('JSON.stringify(body)'));
  };
  const body = {
    context: { client: {} },
    playerRequest: { videoId: 'abc', racyCheckOk: true },
    watchNextRequest: { videoId: 'abc' },
  };
  const before = structuredClone(body);
  assert.deepEqual(sent('www.youtube.com', body), { ...before, playerRequest: { ...before.playerRequest, params: 'eAFgAQ' } });
  assert.equal(sent('www.youtube.com', body, '').playerRequest.params, 'eAFgAQ', 'the header is not there yet');
  assert.deepEqual(body, before, "the site's own object stays as it was");
  assert.deepEqual(sent('www.youtube.com', { videoId: 'abc' }), { videoId: 'abc' }, 'other requests');
  assert.deepEqual(sent('www.youtube.com', body, ' logo-type="YOUTUBE_PREMIUM_LOGO"'), before, 'Premium has no ads');
  assert.deepEqual(sent('example.org', body), before);
});

test('YouTube: a video opened by the user starts with sound, a preview in the feed stays silent', () => {
  // Відповідь без реклами приходить із вказівкою почати без звуку (muteOnStart).
  const player = (videoId) => ({
    videoDetails: { videoId },
    playerConfig: { audioConfig: { loudnessDb: -1, muteOnStart: true } },
  });
  const received = (host, address, answer) => {
    const { window } = new JSDOM('', { url: `https://${host}${address}`, runScripts: 'outside-only' });
    window.setInterval = () => 0;
    window.eval(`(${script})`)(host, [], [], () => undefined, 'mark');
    window.answer = JSON.stringify(answer);
    return JSON.parse(JSON.stringify(window.eval('JSON.parse(answer)')));
  };
  const loud = { ...player('new'), playerConfig: { audioConfig: { loudnessDb: -1 } } };
  // Перехід на відео: плеєр — лише частина відповіді. Адреса на цей час може бути ще попередня.
  assert.deepEqual(received('www.youtube.com', '/', { playerResponse: player('new') }), { playerResponse: loud });
  // Повторний запит латки uBlock: уся відповідь — про відео, відкрите на сторінці.
  assert.deepEqual(received('www.youtube.com', '/watch?v=new', player('new')), loud);
  assert.deepEqual(received('www.youtube.com', '/watch?v=old', player('new')), player('new'), 'a preview next to a video');
  assert.deepEqual(received('www.youtube.com', '/', player('new')), player('new'), 'a preview in the feed');
  assert.deepEqual(received('example.org', '/', { playerResponse: player('new') }), { playerResponse: player('new') });
  for (const other of [null, 0, 'text', [], {}, { playerResponse: null }, { playerResponse: { playerConfig: {} } }]) {
    assert.deepEqual(received('www.youtube.com', '/watch', other), other);
  }
});
