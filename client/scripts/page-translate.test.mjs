import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const script = readFileSync(new URL('../../server/src/page-translate.js', import.meta.url), 'utf8');
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Сторінка зі скриптом перекладу; браузер (Rust) — тут: «перекладає» великими літерами. */
function setup(body, { visible = () => true } = {}) {
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><title>News</title></head><body>${body}</body></html>`, {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const messages = [];
  let listener;
  let answer = true;
  const observers = [];
  window.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) {
      this.targets.add(target);
      if (visible(target)) queueMicrotask(() => this.show(target));
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    show(target) {
      if (this.targets.has(target)) this.callback([{ target, isIntersecting: true }]);
    }
  };
  const send = (data) => listener({ data });
  window.chrome = {
    webview: {
      postMessage(text) {
        const message = JSON.parse(text);
        messages.push(message);
        if (message.blocks) {
          queueMicrotask(() =>
            send(
              answer
                ? {
                    astra: 'page-translate',
                    id: message.id,
                    languages: { en: 9 },
                    blocks: message.blocks.map((b) => b.map((t) => t.toUpperCase())),
                  }
                : { astra: 'page-translate', id: message.id, error: true }
            )
          );
        }
      },
      addEventListener: (_, callback) => (listener = callback),
    },
  };
  window.eval(`(${script})`)('token');
  return {
    dom,
    document: window.document,
    messages,
    states: () => messages.filter((message) => message.state).map((message) => message.state),
    blocks: () => messages.flatMap((message) => message.blocks ?? []),
    start: (language = 'uk') => send({ astra: 'page-translate', command: 'start', language }),
    stop: () => send({ astra: 'page-translate', command: 'stop' }),
    show: (target) => observers.at(-1).show(target),
    offline: () => (answer = false),
  };
}

test('translates text in place, keeps the elements and restores the original', async () => {
  const page = setup(
    '<p id="p">Click <a id="a" href="/x">here</a> to read.</p><code>let code</code><input placeholder="Search">'
  );
  const link = page.document.querySelector('#a');
  let clicks = 0;
  link.addEventListener('click', (event) => (event.preventDefault(), clicks++));
  try {
    page.start();
    await settle();
    // Речення з посиланням — одним абзацом, щоб переклад був зв'язним.
    assert.ok(page.blocks().some((block) => block.length === 3 && block[1] === 'here'));
    assert.equal(page.document.querySelector('#p').textContent, 'CLICK HERE TO READ.');
    assert.equal(page.document.title, 'NEWS');
    assert.equal(page.document.querySelector('input').placeholder, 'SEARCH');
    assert.equal(page.document.querySelector('code').textContent, 'let code');
    assert.equal(page.document.documentElement.lang, 'uk');
    assert.equal(page.document.querySelector('#a'), link, 'the element itself must survive');
    link.click();
    assert.equal(clicks, 1);
    assert.deepEqual(page.states(), ['ready', 'working', 'translated']);

    page.stop();
    assert.equal(page.document.querySelector('#p').textContent, 'Click here to read.');
    assert.equal(page.document.title, 'News');
    assert.equal(page.document.querySelector('input').placeholder, 'Search');
    assert.equal(page.document.documentElement.lang, 'en');
    assert.equal(page.states().at(-1), 'original');
  } finally {
    page.dom.window.close();
  }
});

test('translates what is on screen first and the rest once it is scrolled to', async () => {
  const page = setup('<p id="top">Top</p><p id="below">Below</p>', { visible: (target) => target.id !== 'below' });
  try {
    page.start();
    await settle();
    assert.equal(page.document.querySelector('#top').textContent, 'TOP');
    assert.equal(page.document.querySelector('#below').textContent, 'Below');
    page.show(page.document.querySelector('#below'));
    await settle();
    assert.equal(page.document.querySelector('#below').textContent, 'BELOW');
  } finally {
    page.dom.window.close();
  }
});

test('translates text the site adds or changes later, without looping on its own changes', async () => {
  const page = setup('<div id="feed"><p>First</p></div>');
  try {
    page.start();
    await settle();
    const added = page.document.createElement('p');
    added.textContent = 'Second';
    page.document.querySelector('#feed').append(added);
    page.document.querySelector('#feed p').firstChild.data = 'Changed';
    await settle(300);
    assert.equal(page.document.querySelector('#feed').textContent, 'CHANGEDSECOND');
    const requests = page.blocks().length;
    await settle(500);
    assert.equal(page.blocks().length, requests, 'its own changes must not be translated again');
    // Після «Показати оригінал» нове вже не чіпаємо.
    page.stop();
    page.document.querySelector('#feed').append('Third');
    await settle(300);
    assert.equal(page.document.querySelector('#feed').textContent, 'ChangedSecondThird');
  } finally {
    page.dom.window.close();
  }
});

test('another language is translated from the original, not from the translation', async () => {
  const page = setup('<p>Hello</p>');
  try {
    page.start('uk');
    await settle();
    page.start('pl');
    await settle();
    assert.deepEqual(
      page.blocks().filter(([text]) => /hello/i.test(text)),
      [['Hello'], ['Hello']]
    );
  } finally {
    page.dom.window.close();
  }
});

test('reports an error after a few tries and leaves the page as it was', async () => {
  const page = setup('<p>Hello</p>');
  try {
    page.offline();
    page.start();
    await settle(5200);
    assert.equal(page.states().at(-1), 'error');
    assert.equal(page.document.querySelector('p').textContent, 'Hello');
  } finally {
    page.dom.window.close();
  }
});
