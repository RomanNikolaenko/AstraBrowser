//! Переклад сторінки на місці, як у Chrome: скрипт сторінки (page-translate.js) збирає її текст абзацами, тут його
//! перекладає Google, а скрипт підставляє переклад у ті самі місця. Сторінка не перезавантажується: вхід на сайт,
//! прокрутка й заповнені поля лишаються. Перекладається те, що видно, і далі — в міру прокрутки.
//!
//! Текст іде в Google лише після того, як користувач попросив перекласти. Переклад діє для сайту в цій вкладці, доки
//! не попросять оригінал: наступна сторінка того самого сайту перекладається сама.

use std::{
  collections::HashMap,
  sync::{LazyLock, Mutex},
  thread,
};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Url, Window};

use crate::translate::{agent, is_language, AUTO, ENDPOINT};

/// Скільки тексту приймаємо від сторінки за раз (скрипт шле значно менше).
const MAX_BLOCKS: usize = 100;
const MAX_CHARS: usize = 30_000;

/// Вкладка, сайт якої перекладається: мова перекладу й хост.
struct Active {
  language: String,
  host: String,
}

static ACTIVE: LazyLock<Mutex<HashMap<String, Active>>> = LazyLock::new(Mutex::default);

fn with_active<T>(run: impl FnOnce(&mut HashMap<String, Active>) -> T) -> T {
  run(&mut ACTIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

/// Стан перекладу сторінки — інтерфейсу: `working`, `translated`, `original` чи `error`.
#[derive(Clone, Serialize, specta::Type)]
struct TranslationEvent {
  label: String,
  state: String,
  /// Мова перекладу.
  language: Option<String>,
  /// Мова оригіналу, яку визначив Google.
  source: Option<String>,
}

pub fn page_script(token: &str) -> String {
  format!("({})({});", include_str!("page-translate.js"), Value::from(token))
}

fn start_message(language: &str) -> Value {
  json!({ "astra": "page-translate", "command": "start", "language": language })
}

/// Перекладає сторінку на мову `language`, а без неї — повертає оригінал.
#[tauri::command]
#[specta::specta]
pub fn page_translate(window: Window, label: String, language: Option<String>) -> Result<(), String> {
  let webview = window.get_webview(&label).ok_or_else(|| format!("No page with label {label}"))?;
  let message = match language.filter(|language| is_language(language) && language != AUTO) {
    Some(language) => {
      let url = webview.url().map_err(|error| error.to_string())?;
      let message = start_message(&language);
      with_active(|active| active.insert(label, Active { language, host: host_of(&url) }));
      message
    }
    None => {
      with_active(|active| active.remove(&label));
      json!({ "astra": "page-translate", "command": "stop" })
    }
  };
  crate::page_bridge::post(&webview, &message).map_err(|error| error.to_string())
}

/// Вкладку закрито.
pub fn forget(label: &str) {
  with_active(|active| active.remove(label));
}

fn host_of(url: &Url) -> String {
  let host = url.host_str().unwrap_or_default();
  host.strip_prefix("www.").unwrap_or(host).to_string()
}

/// Повідомлення скрипта сторінки: уривки на переклад (`blocks`) чи його стан (`state`).
pub fn on_page_message(app: &AppHandle, ui: &str, label: &str, source: &str, message: &Value) -> Option<Value> {
  if let Some(blocks) = message.get("blocks") {
    let id = message.get("id")?.as_u64()?;
    let blocks = read_blocks(blocks)?;
    let language = with_active(|active| active.get(label).map(|item| item.language.clone()))?;
    let (app, label) = (app.clone(), label.to_string());
    thread::spawn(move || {
      let reply = match translate(&blocks, &language) {
        Some((blocks, languages)) => json!({ "astra": "page-translate", "id": id, "blocks": blocks, "languages": languages }),
        None => json!({ "astra": "page-translate", "id": id, "error": true }),
      };
      if let Some(webview) = app.get_webview(&label) {
        let _ = crate::page_bridge::post(&webview, &reply);
      }
    });
    return None;
  }

  let state = message.get("state")?.as_str()?;
  // Новий документ у вкладці: той самий сайт перекладається далі, а інший — ні.
  if state == "ready" {
    let host = Url::parse(source).map(|url| host_of(&url)).unwrap_or_default();
    let (same_site, language) = with_active(|active| active.get(label).map(|item| (item.host == host, item.language.clone())))?;
    if same_site {
      return Some(start_message(&language));
    }
    forget(label);
    report(app, ui, label, "original", None);
    return None;
  }
  if ["working", "translated", "original", "error"].contains(&state) {
    let detected = message.get("source").and_then(Value::as_str).filter(|code| is_language(code));
    report(app, ui, label, state, detected);
  }
  None
}

fn report(app: &AppHandle, ui: &str, label: &str, state: &str, source: Option<&str>) {
  let event = TranslationEvent {
    label: label.to_string(),
    state: state.to_string(),
    language: with_active(|active| active.get(label).map(|item| item.language.clone())),
    source: source.map(str::to_string),
  };
  let _ = app.emit_to(ui, "page://translation", event);
}

/// Уривки: кожен — тексти сусідніх вузлів одного абзацу («Натисніть », «тут», « щоб завантажити»).
fn read_blocks(value: &Value) -> Option<Vec<Vec<String>>> {
  let blocks: Vec<Vec<String>> = serde_json::from_value(value.clone()).ok()?;
  let chars: usize = blocks.iter().flatten().map(|text| text.chars().count()).sum();
  (!blocks.is_empty() && blocks.len() <= MAX_BLOCKS && chars <= MAX_CHARS && blocks.iter().all(|block| !block.is_empty()))
    .then_some(blocks)
}

/// Перекладені уривки (у тих самих вузлах) і скільки символів якою мовою в них було.
type Reply = (Vec<Vec<String>>, HashMap<String, usize>);

fn translate(blocks: &[Vec<String>], target: &str) -> Option<Reply> {
  let form: Vec<(&str, String)> = blocks.iter().map(|block| ("q", encode(block))).collect();
  let mut response = agent()
    .post(ENDPOINT)
    .query("client", "dict-chrome-ex")
    .query("format", "html")
    .query("sl", AUTO)
    .query("tl", target)
    .send_form(form)
    .map_err(|error| log::warn!("Переклад сторінки: {error}"))
    .ok()?;
  let body = response.body_mut().read_to_string().ok()?;
  read_reply(&serde_json::from_str(&body).ok()?, blocks, target)
}

/// Відповідь Google: `[["переклад", "мова"], …]` — по одному на кожен уривок.
fn read_reply(reply: &Value, blocks: &[Vec<String>], target: &str) -> Option<Reply> {
  let items = reply.as_array().filter(|items| items.len() == blocks.len())?;
  let short = |code: &str| code.split('-').next().unwrap_or_default().to_string();
  let mut languages: HashMap<String, usize> = HashMap::new();
  let mut translated = Vec::with_capacity(blocks.len());
  for (item, block) in items.iter().zip(blocks) {
    let html = item.get(0)?.as_str()?;
    let language = item.get(1).and_then(Value::as_str).unwrap_or_default();
    // Уже потрібною мовою — лишається, як було.
    if short(language) == short(target) {
      translated.push(block.clone());
      continue;
    }
    *languages.entry(language.to_string()).or_default() += block.iter().map(|text| text.chars().count()).sum::<usize>();
    translated.push(decode(html, block));
  }
  Some((translated, languages))
}

/// Абзац для Google: кожен вузол — у своїй мітці `<a i=N>`, щоб у перекладі було видно, що куди.
fn encode(block: &[String]) -> String {
  let escape = |text: &str| text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('\n', "<br>");
  match block {
    [single] => escape(single),
    _ => block.iter().enumerate().map(|(index, text)| format!("<a i={index}>{}</a>", escape(text))).collect(),
  }
}

/// Переклад абзацу назад у його вузли. Google міняє мітки місцями, повторює й вкладає одну в одну; читатися ж текст має
/// в порядку перекладу. Тож уривки, чиї мітки йдуть за порядком (їх — якнайбільше тексту), лягають у свої вузли, а
/// переставлені — у вузол перед ними: посилання може охопити сусіднє слово, але речення лишається зв'язним.
fn decode(html: &str, original: &[String]) -> Vec<String> {
  let pieces = pieces(html, original.len());
  let kept = in_order(&pieces);
  let mut nodes = vec![String::new(); original.len()];
  let mut current = kept.first().map_or(0, |first| pieces[*first].0);
  for (at, (index, text)) in pieces.iter().enumerate() {
    if kept.binary_search(&at).is_ok() {
      current = *index;
    }
    nodes[current].push_str(text);
  }

  // Пробіли з країв абзацу — як в оригіналі.
  let (Some(first), Some(last)) = (original.first(), original.last()) else {
    return nodes;
  };
  let lead = &first[..first.len() - first.trim_start().len()];
  let trail = &last[last.trim_end().len()..];
  if let Some(node) = nodes.first_mut() {
    *node = format!("{lead}{}", node.trim_start());
  }
  if let Some(node) = nodes.last_mut() {
    *node = format!("{}{trail}", node.trim_end());
  }
  nodes
}

/// Уривки перекладу по черзі: номер вузла (найглибшої відкритої мітки) і текст. Пробіли між мітками — в кінці
/// попереднього уривка, але не там, де їх не буває: «тут , щоб», «веб -браузер», «[ 1]».
fn pieces(html: &str, count: usize) -> Vec<(usize, String)> {
  let mut pieces: Vec<(usize, String)> = Vec::new();
  // Єдиний вузол іде без міток.
  let mut open: Vec<usize> = if count == 1 { vec![0] } else { Vec::new() };
  let mut gap = String::new();
  let mut rest = html;
  while !rest.is_empty() {
    let text = if let Some(end) = rest.strip_prefix('<').and_then(|tag| tag.find('>')) {
      let tag = &rest[1..=end];
      rest = &rest[end + 2..];
      if tag == "/a" {
        open.pop();
        continue;
      }
      if let Some(index) = tag.strip_prefix("a i=").and_then(|index| index.trim_matches('"').parse().ok()) {
        open.push(usize::min(index, count - 1));
        continue;
      }
      if !tag.starts_with("br") {
        continue;
      }
      // Після розриву рядка Google ставить пробіл.
      rest = rest.strip_prefix(' ').unwrap_or(rest);
      "\n".to_string()
    } else {
      let end = rest.char_indices().skip(1).find(|(_, char)| *char == '<').map_or(rest.len(), |(at, _)| at);
      let text = unescape(&rest[..end]);
      rest = &rest[end..];
      text
    };
    let Some(&index) = open.last() else {
      gap.push_str(&text);
      continue;
    };
    let gap = std::mem::take(&mut gap);
    if let Some((_, previous)) = pieces.last_mut().filter(|(_, previous)| needs_space(previous, &gap, &text)) {
      previous.push_str(&gap);
    }
    pieces.push((index, text));
  }
  pieces
}

fn needs_space(before: &str, gap: &str, after: &str) -> bool {
  let hyphen = after.strip_prefix('-').is_some_and(|word| word.starts_with(char::is_alphanumeric));
  let closing = after.trim_start().starts_with([',', '.', ';', ':', '!', '?', ')', ']', '»', '”', '…']);
  gap.contains('\n') || !(hyphen || closing || before.ends_with(['(', '[', '«', '“']))
}

/// Які уривки лишити у своїх вузлах: неспадний за номерами ряд, у якому найбільше тексту.
fn in_order(pieces: &[(usize, String)]) -> Vec<usize> {
  let mut best: Vec<(usize, Option<usize>)> = Vec::with_capacity(pieces.len());
  for (at, (index, text)) in pieces.iter().enumerate() {
    let (weight, previous) = (0..at)
      .filter(|before| pieces[*before].0 <= *index)
      .map(|before| (best[before].0, Some(before)))
      .max_by_key(|(weight, _)| *weight)
      .unwrap_or((0, None));
    best.push((weight + text.chars().count(), previous));
  }
  let mut kept = Vec::new();
  let mut at = (0..best.len()).max_by_key(|at| best[*at].0);
  while let Some(current) = at {
    kept.push(current);
    at = best[current].1;
  }
  kept.reverse();
  kept
}

/// Символи HTML (`&amp;`, `&#39;`…) — текстом; невідоме лишається, як є.
fn unescape(text: &str) -> String {
  let mut plain = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(start) = rest.find('&') {
    plain.push_str(&rest[..start]);
    rest = &rest[start..];
    let entity = rest.find(';').filter(|end| *end <= 10).map(|end| &rest[1..end]);
    let char = entity.and_then(|entity| match entity {
      "amp" => Some('&'),
      "lt" => Some('<'),
      "gt" => Some('>'),
      "quot" => Some('"'),
      "apos" => Some('\''),
      "nbsp" => Some('\u{a0}'),
      _ => {
        let code = entity.strip_prefix('#')?;
        let code = code.strip_prefix(['x', 'X']).map_or_else(|| code.parse().ok(), |hex| u32::from_str_radix(hex, 16).ok())?;
        char::from_u32(code)
      }
    });
    match (char, entity) {
      (Some(char), Some(entity)) => {
        plain.push(char);
        rest = &rest[entity.len() + 2..];
      }
      _ => {
        plain.push('&');
        rest = &rest[1..];
      }
    }
  }
  plain.push_str(rest);
  plain
}

#[cfg(test)]
mod tests {
  use super::*;

  fn block(texts: &[&str]) -> Vec<String> {
    texts.iter().map(ToString::to_string).collect()
  }

  #[test]
  fn marks_every_node_and_escapes_its_text() {
    assert_eq!(encode(&block(&["Tom & <b>\nJerry"])), "Tom &amp; &lt;b&gt;<br>Jerry");
    assert_eq!(encode(&block(&["Click ", "here"])), "<a i=0>Click </a><a i=1>here</a>");
  }

  #[test]
  fn puts_the_translation_back_into_its_nodes() {
    let original = block(&["Click ", "here", " to download the red file"]);
    assert_eq!(
      decode("<a i=0>Натисніть</a> <a i=1>тут</a> <a i=2>, щоб завантажити червоний файл</a>", &original),
      block(&["Натисніть ", "тут", ", щоб завантажити червоний файл"])
    );
    // Пробілів, яких не буває, немає.
    let marks = block(&["Web", " browser", "[", "1", "]"]);
    let html = "<a i=0>Веб</a> <a i=1>-браузер</a> <a i=2>[</a> <a i=3>1</a> <a i=4>]</a>";
    assert_eq!(decode(html, &marks).concat(), "Веб-браузер [1]");
  }

  #[test]
  fn reads_in_the_order_of_the_translation() {
    // Поміняні місцями й вкладені мітки: жодне слово не губиться, а речення читається, як його переклали.
    let html = "<a i=2>Найбільше</a> <a i=0>місто</a> <a i=1>України</a> <a i=3><a i=2>за населенням</a>, столиця</a>";
    let nodes = decode(html, &block(&["The city", "of Ukraine", "most populous", ", the capital"]));
    assert_eq!(nodes.concat(), "Найбільше місто України за населенням, столиця");
    assert_eq!(nodes[3], ", столиця");
    assert_eq!(decode("", &block(&["a", "b"])), block(&["", ""]));
  }

  #[test]
  fn keeps_line_breaks_entities_and_outer_spaces() {
    assert_eq!(
      decode("Перший &lt;рядок&gt;<br> Другий &#39;рядок&#x27; &amp; ще", &block(&["  First\nSecond "])),
      block(&["  Перший <рядок>\nДругий 'рядок' & ще "])
    );
    assert_eq!(unescape("AT&T &unknown; &"), "AT&T &unknown; &");
  }

  #[test]
  fn leaves_text_already_in_the_target_language() {
    let blocks = [block(&["Привіт"]), block(&["Good morning"]), block(&["Hola"])];
    let reply = json!([["Привіт!", "uk"], ["Доброго ранку", "en"], ["Привіт", "es"]]);
    let (translated, languages) = read_reply(&reply, &blocks, "uk").expect("відповідь");
    assert_eq!(translated, [block(&["Привіт"]), block(&["Доброго ранку"]), block(&["Привіт"])]);
    assert_eq!(languages, HashMap::from([("en".to_string(), 12), ("es".to_string(), 4)]));
    // Не стільки відповідей, скільки уривків, — не наша відповідь.
    assert!(read_reply(&json!([["a", "en"]]), &blocks, "uk").is_none());
  }

  #[test]
  fn refuses_too_much_text() {
    assert!(read_blocks(&json!([["a"]])).is_some());
    assert!(read_blocks(&json!([[]])).is_none());
    assert!(read_blocks(&json!([["a".repeat(MAX_CHARS + 1)]])).is_none());
    assert!(read_blocks(&json!("a")).is_none());
  }
}
