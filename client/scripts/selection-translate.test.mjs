import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const script = readFileSync(new URL('../../server/src/selection-translate.js', import.meta.url), 'utf8');

// jsdom нічого не розкладає на екрані, тож розкладка своя: кожен абзац — із рядків по 20 літер 10×20 px, від x=100.
const COLUMNS = 20;
const [WIDTH, HEIGHT, LEFT] = [10, 20, 100];
const ICON = 30;

function open(paragraphs, { top = 300, height = 800 } = {}) {
  const html = paragraphs.map((text) => `<p>${text}</p>`).join('\n');
  const { window } = new JSDOM(`<body>${html}</body>`, { url: 'https://example.test/', runScripts: 'outside-only' });
  const { document } = window;
  Object.assign(window, { innerWidth: 1000, innerHeight: height, setTimeout: (callback) => callback() });
  window.chrome = { webview: { postMessage: () => undefined, addEventListener: () => undefined } };
  window.CSSStyleSheet.prototype.replaceSync = () => undefined;

  const nodes = [...document.querySelectorAll('p')].map((paragraph) => paragraph.firstChild);
  let line = 0;
  const firstLine = new Map(
    nodes.map((node) => [node, (line += Math.ceil(node.length / COLUMNS)) - Math.ceil(node.length / COLUMNS)])
  );
  window.Range.prototype.getClientRects = function () {
    return nodes.flatMap((node) => {
      const from = node === this.startContainer ? this.startOffset : 0;
      const to = node === this.endContainer ? this.endOffset : node.length;
      const rects = [];
      for (let at = from; this.intersectsNode(node) && at < to; at = (Math.floor(at / COLUMNS) + 1) * COLUMNS) {
        const row = Math.floor(at / COLUMNS);
        const end = Math.min(to, (row + 1) * COLUMNS);
        const [left, y] = [LEFT + (at % COLUMNS) * WIDTH, top + (firstLine.get(node) + row) * HEIGHT];
        const width = (end - at) * WIDTH;
        rects.push({ left, right: left + width, top: y, bottom: y + HEIGHT, width, height: HEIGHT });
      }
      return rects;
    });
  };
  window.Range.prototype.getBoundingClientRect = function () {
    const rects = this.getClientRects();
    const [left, right] = [Math.min(...rects.map((rect) => rect.left)), Math.max(...rects.map((rect) => rect.right))];
    const [y, bottom] = [Math.min(...rects.map((rect) => rect.top)), Math.max(...rects.map((rect) => rect.bottom))];
    return { left, right, top: y, bottom, width: right - left, height: bottom - y };
  };

  // Значок — у закритому shadow DOM: беремо корінь тоді, коли скрипт його створює.
  let root = null;
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) {
    return (root = attachShadow.call(this, options));
  };
  window.eval(`(${script})`)('token', 'uk');

  /** Тягнемо виділення від однієї літери до іншої: [абзац, позиція]. */
  const drag = ([fromParagraph, from], [toParagraph, to]) => {
    window.getSelection().setBaseAndExtent(nodes[fromParagraph], from, nodes[toParagraph], to);
    return released();
  };
  const released = () => {
    document.dispatchEvent(new window.MouseEvent('mouseup', { button: 0, bubbles: true }));
    const icon = root.querySelector('.icon');
    assert.equal(icon.hidden, false, 'the button is shown');
    const [x, y] = [parseFloat(icon.style.left), parseFloat(icon.style.top)];
    return { x: x + ICON / 2, top: y, bottom: y + ICON };
  };
  return { window, nodes, drag, released };
}

/** Кнопка — над літерою чи під нею, поруч із її краєм. */
const near = (icon, x) => assert.ok(Math.abs(icon.x - x) <= WIDTH, `the button is at ${icon.x}, the letter at ${x}`);

test('the button stands at the letter where the selection was finished', () => {
  // Три рядки: 300–320, 320–340 і 340–360.
  const { drag } = open(['а'.repeat(50)]);

  const down = drag([0, 5], [0, 27]);
  assert.ok(down.top >= 340 && down.top <= 350, `dragged down: right below the last letter, not at ${down.top}`);
  near(down, LEFT + 7 * WIDTH);

  const up = drag([0, 27], [0, 5]);
  assert.ok(up.bottom <= 300 && up.bottom >= 290, `dragged up: right above the first letter, not at ${up.bottom}`);
  near(up, LEFT + 5 * WIDTH);
});

test('the button skips what is selected but not visible: spaces and the start of the next paragraph', () => {
  const { window, nodes, drag, released } = open(['слово  ', 'далі']);
  near(drag([0, 0], [0, 7]), LEFT + 5 * WIDTH);

  // Потрійний клік: виділення закінчується на початку наступного абзацу, а видно його лише в цьому.
  window.getSelection().setBaseAndExtent(nodes[0], 0, nodes[1].parentNode, 0);
  const icon = released();
  near(icon, LEFT + 5 * WIDTH);
  assert.ok(icon.top >= 320 && icon.top <= 330);
});

test('the button stays on the screen when there is no room at that side or the letter is out of view', () => {
  const atBottom = open(['а'.repeat(20)], { top: 770 }).drag([0, 0], [0, 8]);
  assert.ok(atBottom.bottom <= 770, 'no room below the last line: above it');
  const atTop = open(['а'.repeat(20)], { top: 5 }).drag([0, 8], [0, 0]);
  assert.ok(atTop.top >= 25, 'no room above the first line: below it');
  // Виділили все: кінець тексту далеко під екраном.
  const long = open(['а'.repeat(2000)], { height: 600 }).drag([0, 0], [0, 2000]);
  assert.ok(long.top > 0 && long.bottom <= 600);
});
