(token) => {
  // Переклад сторінки на місці, як у Chrome (page_translate.rs): текст збирається абзацами, перекладений — іде в ті самі
  // текстові вузли. Елементи сторінки не змінюються, тож її кнопки, поля й скрипти працюють далі. Перекладається те, що
  // видно, і ще на екран уперед; решта — коли до неї прокрутять. Новий текст (стрічка, коментарі) — щойно з'явиться.
  if (window.top !== window || !window.chrome || !window.chrome.webview) {
    return;
  }
  const webview = window.chrome.webview;
  const post = webview.postMessage.bind(webview);
  const toJson = JSON.stringify;
  const later = window.setTimeout.bind(window);
  const styleOf = window.getComputedStyle.bind(window);

  const SKIP =
    'script, style, noscript, template, textarea, select, svg, math, code, kbd, samp, pre, [translate="no"], .notranslate, ' +
    '[contenteditable=""], [contenteditable="true"], .material-icons, .material-symbols-outlined, .google-symbols';
  const LETTERS = /\p{L}/u;
  // Скільки абзаців і символів — в одному запиті, і скільки запитів — водночас.
  const BATCH = 40;
  const BATCH_CHARS = 4000;
  const PARALLEL = 3;
  const RUN_CHARS = 2000;
  const RETRIES = 2;

  let language = '';
  let session = 0;
  let request = 0;
  let active = 0;
  let failures = 0;
  let detected = '';
  /** Скільки тексту якою мовою трапилося: мова сторінки — та, якої найбільше. */
  let languages = new Map();
  let pageLanguage = null;
  let shown = false;
  /** Перекладений вузол: що в ньому було, що стало і в яких атрибутах (placeholder). */
  let records = new WeakMap();
  /** Абзаци, що чекають, поки їх буде видно: елемент → його абзаци. */
  let waiting = new Map();
  let queue = [];
  const sent = new Map();
  let visible = null;
  let changes = null;
  const dirty = new Set();
  let settling = false;

  const say = (state) => post(toJson({ astra: 'page-translate', token, state, source: detected || undefined }));

  // --- Вузли: текст чи підказка поля ---
  const read = (node) => (node.nodeType === Node.TEXT_NODE ? node.data : node.getAttribute('placeholder') || '');
  const write = (node, text) => (node.nodeType === Node.TEXT_NODE ? (node.data = text) : node.setAttribute('placeholder', text));
  /** Текст вузла мовою оригіналу, навіть якщо він уже перекладений. */
  const original = (node) => {
    const record = records.get(node);
    return record && record.translated === read(node) ? record.original : read(node);
  };
  const isDone = (node) => records.get(node)?.translated === read(node);

  // --- Абзаци ---
  const inline = (element) => {
    const display = styleOf(element).display;
    return display === 'inline' || display === 'contents' || display.startsWith('ruby');
  };

  /** Сайт просить цього не перекладати. Про весь документ (translate="no" на html) — вирішив уже користувач. */
  const skipped = (element) => {
    const found = element.closest(SKIP);
    return !!found && found !== document.body && found !== document.documentElement;
  };

  /** Абзаци всередині `root`: сусідні тексти, між якими немає блокових елементів. */
  function scan(root) {
    let run = [];
    const flush = (container) => {
      if (run.length && run.some((node) => LETTERS.test(original(node))) && !run.every(isDone)) {
        wait(container, run);
      }
      run = [];
    };
    const visit = (parent, container) => {
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.data.trim()) {
            run.push(child);
            if (run.reduce((sum, node) => sum + node.data.length, 0) > RUN_CHARS) {
              flush(container);
            }
          }
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) {
          continue;
        }
        if (child.matches('input[placeholder], textarea[placeholder]') && LETTERS.test(original(child)) && !isDone(child)) {
          wait(child, [child]);
        }
        if (child.localName === 'br' || child.matches(SKIP)) {
          flush(container);
          continue;
        }
        if (child.shadowRoot) {
          watch(child.shadowRoot);
          flush(container);
          visit(child.shadowRoot, child);
          flush(child);
        }
        if (inline(child)) {
          visit(child, container);
        } else {
          flush(container);
          visit(child, child);
          flush(child);
        }
      }
    };
    const container = root.nodeType === Node.ELEMENT_NODE ? root : root.host || document.documentElement;
    visit(root, container);
    flush(container);
  }

  function wait(container, run) {
    // Заголовок вкладки місця на сторінці не має — одразу.
    if (container.localName === 'title') {
      queue.push(run);
      return;
    }
    const runs = waiting.get(container);
    if (runs) {
      runs.push(run);
    } else {
      waiting.set(container, [run]);
      visible.observe(container);
    }
  }

  function onVisible(entries) {
    for (const entry of entries) {
      if (entry.isIntersecting && waiting.has(entry.target)) {
        queue.push(...waiting.get(entry.target));
        waiting.delete(entry.target);
        visible.unobserve(entry.target);
      }
    }
    pump();
  }

  // --- Запити ---
  /** Вузли абзацу текстом: пробіли — як їх видно, розриви рядків — лише там, де сторінка їх показує. */
  function texts(run) {
    const parent = run[0].parentElement;
    const lines = run[0].nodeType === Node.TEXT_NODE && parent && /^(pre|break)/.test(styleOf(parent).whiteSpace);
    return run.map((node, index) => {
      const text = original(node);
      const clean = lines ? text.replace(/[^\S\n]+/g, ' ') : text.replace(/\s+/g, ' ');
      // Порожній вузол між двома словами (<b>a</b> <i>b</i>) не надсилається, тож пробіл — до попереднього.
      const next = node.nextSibling || node.parentElement?.nextSibling;
      const spaced = index < run.length - 1 && next?.nodeType === Node.TEXT_NODE && next !== run[index + 1] && !next.data.trim();
      return spaced && !/\s$/.test(clean) ? clean + ' ' : clean;
    });
  }

  function pump() {
    while (language && active < PARALLEL && queue.length) {
      const runs = [];
      const blocks = [];
      let chars = 0;
      while (queue.length && runs.length < BATCH && (!runs.length || chars < BATCH_CHARS)) {
        const run = queue.shift().filter((node) => node.isConnected);
        if (!run.length || run.every(isDone)) {
          continue;
        }
        const block = texts(run);
        chars += block.reduce((sum, text) => sum + text.length, 0);
        runs.push(run);
        blocks.push(block);
      }
      if (!runs.length) {
        break;
      }
      const id = ++request;
      sent.set(id, { runs, before: runs.map((run) => run.map(read)), session });
      active++;
      post(toJson({ astra: 'page-translate', token, id, blocks }));
    }
    if (language && !active && !queue.length && !shown) {
      shown = true;
      say('translated');
    }
  }

  function onReply(data) {
    const batch = sent.get(data.id);
    if (!batch) {
      return;
    }
    sent.delete(data.id);
    if (batch.session !== session) {
      return;
    }
    active--;
    if (data.error || !Array.isArray(data.blocks)) {
      queue.unshift(...batch.runs);
      if (++failures > RETRIES) {
        // Google не відповідає: що встигли — лишається перекладеним, решту спробуємо, коли попросять знову.
        language = '';
        disconnect();
        say('error');
      } else {
        later(() => batch.session === session && pump(), failures * 1500);
      }
      return;
    }
    failures = 0;
    for (const [code, chars] of Object.entries(data.languages || {})) {
      languages.set(code, (languages.get(code) || 0) + chars);
    }
    const most = [...languages].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    if (most !== detected) {
      detected = most;
      shown = false;
    }
    batch.runs.forEach((run, block) =>
      run.forEach((node, index) => {
        const text = data.blocks[block]?.[index];
        // Сторінка тим часом змінила цей текст сама — новий перекладеться окремо.
        if (typeof text !== 'string' || read(node) !== batch.before[block][index]) {
          return;
        }
        const source = original(node);
        records.set(node, { original: source, translated: text });
        if (read(node) !== text) {
          write(node, text);
        }
      })
    );
    if (!shown) {
      shown = true;
      say('translated');
    }
    pump();
  }

  // --- Зміни на сторінці ---
  const OBSERVE = { childList: true, subtree: true, characterData: true };
  let watched = new WeakSet();
  function watch(root) {
    if (!watched.has(root)) {
      watched.add(root);
      changes.observe(root, OBSERVE);
    }
  }

  function onChanges(mutations) {
    for (const { type, target, addedNodes } of mutations) {
      if (type === 'characterData' ? !isDone(target) : addedNodes.length) {
        dirty.add(type === 'characterData' ? target.parentNode : target);
      }
    }
    if (dirty.size && !settling) {
      settling = true;
      later(settle, 200);
    }
  }

  function settle() {
    settling = false;
    const roots = [...dirty];
    dirty.clear();
    if (!language) {
      return;
    }
    const scanned = new Set();
    for (let root of roots) {
      // Абзац починається з найближчого блокового предка.
      while (root && root.nodeType === Node.ELEMENT_NODE && root !== document.body && inline(root) && root.parentNode) {
        root = root.parentNode;
      }
      if (root?.isConnected && !scanned.has(root) && !(root.nodeType === Node.ELEMENT_NODE && skipped(root))) {
        scanned.add(root);
        scan(root);
      }
    }
    pump();
  }

  function disconnect() {
    visible?.disconnect();
    changes?.disconnect();
    waiting = new Map();
    dirty.clear();
  }

  // --- Команди браузера ---
  /** Кожен текст, який ми переклали, — як був. */
  function restore() {
    const back = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (records.has(node) && isDone(node)) {
          write(node, records.get(node).original);
        }
        if (node.shadowRoot) {
          back(node.shadowRoot);
        }
      }
    };
    back(document);
    records = new WeakMap();
    if (pageLanguage !== null) {
      document.documentElement.lang = pageLanguage;
      pageLanguage = null;
    }
  }

  function stop() {
    session++;
    language = '';
    active = 0;
    queue = [];
    sent.clear();
    disconnect();
    restore();
  }

  function start(target) {
    if (!document.body) {
      return;
    }
    stop();
    language = target;
    failures = 0;
    shown = false;
    detected = '';
    languages = new Map();
    say('working');
    pageLanguage = document.documentElement.lang;
    document.documentElement.lang = target;
    visible = new IntersectionObserver(onVisible, { rootMargin: '100% 0px' });
    changes = new MutationObserver(onChanges);
    watched = new WeakSet();
    watch(document.documentElement);
    const title = document.querySelector('head > title');
    if (title) {
      scan(title);
    }
    scan(document.body);
    // Видиме прийде від onVisible, а сторінка без жодного тексту — одразу готова.
    if (queue.length || !waiting.size) {
      pump();
    }
  }

  webview.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.astra !== 'page-translate') {
      return;
    }
    if (data.command === 'start' && typeof data.language === 'string') {
      start(data.language);
    } else if (data.command === 'stop') {
      stop();
      detected = '';
      say('original');
    } else if (data.id) {
      onReply(data);
    }
  });

  // Новий документ: якщо сайт у цій вкладці перекладають, браузер відповість командою «start».
  const ready = () => say('ready');
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready, { once: true });
  } else {
    ready();
  }
  // Сторінка з кешу «Назад» лишилася, якою була, — перекладеною чи ні.
  window.addEventListener('pageshow', (event) => event.persisted && say(language ? 'translated' : 'original'));
}
