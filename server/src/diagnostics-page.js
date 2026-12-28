(token) => {
  // Докладний журнал (diagnostics.rs), лише коли користувач його ввімкнув: що сталося з відео, прокруткою, розміром і
  // видимістю сторінки. Набраного тексту й вмісту сторінки тут немає: з клавіш — лише ті, що прокручують чи ведуть фокус.
  if (window.top !== window || !window.chrome || !window.chrome.webview) {
    return;
  }
  const webview = window.chrome.webview;
  const post = webview.postMessage.bind(webview);
  const toJson = JSON.stringify;
  const parse = JSON.parse;
  const every = window.setInterval.bind(window);
  const later = window.setTimeout.bind(window);
  const cancel = window.clearTimeout.bind(window);
  const now = performance.now.bind(performance);
  const resources = performance.getEntriesByType.bind(performance);

  // Не більше стількох записів за хвилину: сторінка з десятками відео не має забити журнал.
  const PER_MINUTE = 120;
  let left = PER_MINUTE;
  every(() => (left = PER_MINUTE), 60_000);
  const note = (text) => {
    if (left > 0) {
      left--;
      post(toJson({ astra: 'diagnostics', token, text }));
    }
  };
  const page = () => location.host + '/' + location.pathname.split('/')[1].slice(0, 40);
  const top = () => Math.round(window.scrollY);
  const size = () => innerWidth + 'x' + innerHeight;

  note(`документ ${page()} ${document.visibilityState} ${size()}`);

  // --- Видимість, повний екран, розмір ---
  document.addEventListener('visibilitychange', () => note(`видимість ${document.visibilityState} y=${top()} ${size()}`), true);
  document.addEventListener('fullscreenchange', () => note(`повний екран ${!!document.fullscreenElement} y=${top()} ${size()}`), true);
  window.addEventListener('pageshow', (event) => event.persisted && note(`сторінка з кешу y=${top()}`), true);
  document.addEventListener('resume', () => note(`прокинулася y=${top()}`), true);
  // Перехід без перезавантаження (YouTube, стрічки): прокрутка нагору після нього — від сайту, а не збій.
  window.navigation?.addEventListener('currententrychange', (event) => {
    if (event.navigationType === 'push' || event.navigationType === 'traverse') {
      note(`перехід усередині сайту ${page()} y=${top()}`);
    }
  });
  let resized = 0;
  window.addEventListener('resize', () => {
    cancel(resized);
    resized = later(() => note(`розмір ${size()} y=${top()}`), 300);
  });

  // --- Прокрутка, якої користувач не робив ---
  const SCROLL_KEYS = ['Tab', ' ', 'PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp', 'Escape'];
  const INPUT_MS = 1000;
  const JUMP = 100;
  let input = -INPUT_MS;
  let cause = '';
  let last = 0;
  const touched = (what) => {
    input = now();
    cause = what;
  };
  for (const type of ['wheel', 'touchmove', 'pointerdown']) {
    window.addEventListener(type, () => touched(type), { capture: true, passive: true });
  }
  window.addEventListener(
    'keydown',
    (event) => {
      const field = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]');
      if (field || !SCROLL_KEYS.includes(event.key)) {
        return;
      }
      const key = event.key === ' ' ? 'Space' : event.key;
      touched(key);
      note(`клавіша ${key} y=${top()}`);
    },
    true
  );
  window.addEventListener(
    'focusin',
    (event) => {
      // Фокус поза екраном браузер показує прокруткою — тож видно, хто її спричинив.
      const at = event.target instanceof Element ? event.target.getBoundingClientRect().top : 0;
      if (at < 0 || at > innerHeight) {
        cause = `фокус ${event.target.localName}`;
      }
    },
    true
  );
  document.addEventListener(
    'scroll',
    (event) => {
      if (event.target !== document) {
        return;
      }
      const y = top();
      if (Math.abs(y - last) > JUMP && now() - input > INPUT_MS) {
        note(`прокрутка без дії користувача ${last}→${y} (востаннє: ${cause || 'нічого'})`);
      }
      last = y;
    },
    true
  );

  // --- Відео ---
  const describe = (video) => {
    const loaded = video.buffered.length ? video.buffered.end(video.buffered.length - 1).toFixed(1) : '0';
    return (
      `t=${video.currentTime.toFixed(1)}/${Number.isFinite(video.duration) ? video.duration.toFixed(0) : '?'} ready=${video.readyState}` +
      ` net=${video.networkState} buf=${loaded}${video.paused ? ' пауза' : ''}${video.error ? ` помилка=${video.error.code}` : ''}`
    );
  };
  const main = () => {
    let best = null;
    let area = 60_000;
    for (const video of document.querySelectorAll('video')) {
      const box = video.getBoundingClientRect();
      if (box.width * box.height > area) {
        area = box.width * box.height;
        best = video;
      }
    }
    return best;
  };
  for (const type of ['loadstart', 'playing', 'waiting', 'stalled', 'error', 'emptied', 'ended']) {
    document.addEventListener(
      type,
      (event) => event.target instanceof HTMLVideoElement && event.target === main() && note(`відео ${type} ${describe(event.target)}`),
      true
    );
  }

  // Запити плеєра YouTube: опис відео (get_watch, player) і саме відео. Свій список, бо той, що в сторінки, YouTube очищає.
  // Статус 0 — запит скасовано або він не дійшов; розмір показує, чи не порожня відповідь.
  const requests = [];
  if (location.host === 'www.youtube.com') {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const name = /\/youtubei\/v1\/(get_watch|player)\b|\.googlevideo\.com\/(videoplayback)/.exec(entry.name);
        if (name) {
          requests.push([entry.startTime, `${name[1] ?? name[2]}:${entry.responseStatus}:${entry.encodedBodySize}б:${Math.round(entry.duration)}мс`]);
          requests.splice(0, requests.length - 8);
        }
      }
    }).observe({ type: 'resource', buffered: true });
  }
  const playerRequests = () =>
    requests.map(([start, text]) => `${Math.round((now() - start) / 1000)} с тому ${text}`).join(' | ') || 'немає';

  // Видиме відео, що не вантажиться: останні запити сторінки й повідомлення плеєра — один раз, а тоді — коли ожило.
  const STUCK_MS = 6000;
  const CHECK_MS = 2000;
  let since = 0;
  let told = false;
  let failure = '';
  const tellFailure = () => {
    const message = document.querySelector('.ytp-error')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 120) ?? '';
    if (message && message !== failure) {
      note(`плеєр показує помилку: ${message}`);
      const player = document.getElementById('movie_player');
      let code = '';
      try {
        code = toJson(parse(player.getDebugText(true)).debug_error).slice(0, 260);
      } catch {
        // Плеєр не YouTube або інший, ніж ми знаємо.
      }
      note(`стан відповіді: ${player?.getPlayerResponse?.()?.playabilityStatus?.status ?? 'немає'}, код: ${code || 'немає'}`);
      note(`запити плеєра: ${playerRequests()}`);
    }
    failure = message;
  };
  // Сторінка, яку після помилки оновлює блокувальник (adblock-page.js), закривається раніше за наступну перевірку.
  window.addEventListener('pagehide', tellFailure, true);
  every(() => {
    tellFailure();
    const video = document.visibilityState === 'visible' ? main() : null;
    if (!video || video.readyState >= 3 || video.ended) {
      if (told) {
        note(`відео ожило за ${Math.round((now() - since) / 1000)} с ${video ? describe(video) : 'зникло'}`);
      }
      since = 0;
      told = false;
      return;
    }
    since ||= now();
    if (told || now() - since < STUCK_MS) {
      return;
    }
    told = true;
    const recent = resources('resource')
      .filter((entry) => ['fetch', 'xmlhttprequest', 'video'].includes(entry.initiatorType))
      .slice(-6)
      .map((entry) => {
        const url = new URL(entry.name, location.href);
        // У YouTube за шляхом видно, що це за запит (youtubei/v1/player); деінде там бувають ідентифікатори.
        const depth = /(^|\.)youtube\.com$/.test(url.host) ? 4 : 2;
        return `${url.host}/${url.pathname.split('/').slice(1, depth).join('/').slice(0, 40)}:${entry.responseStatus ?? '?'}:${Math.round(entry.duration)}мс`;
      });
    note(`ВІДЕО НЕ ВАНТАЖИТЬСЯ ${page()} ${describe(video)}`);
    note(`останні запити: ${recent.join(' | ') || 'немає'}`);
    if (location.host === 'www.youtube.com') {
      note(`запити плеєра: ${playerRequests()}`);
    }
  }, CHECK_MS);

  // --- Помилки скриптів сторінки ---
  window.addEventListener('error', (event) => {
    if (event.message) {
      note(`помилка скрипта: ${String(event.message).slice(0, 160)}`);
    }
  });
}
