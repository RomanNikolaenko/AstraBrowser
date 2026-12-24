//! Докладний журнал — для збоїв, що трапляються зрідка й лише в того, хто браузером користується: відео не
//! вантажиться, прокрутка стрибає, вкладка застигає. Вимкнений; вмикає сам користувач у довідці. Пише у
//! `astra-diagnostics.log` поруч зі звичайним журналом (logging.rs), який адрес сайтів не містить і далі.
//!
//! Що там: дії з вкладками, повний екран, стан відео, стрибки прокрутки, запити, що не вдалися чи їх відсік
//! блокувальник. Адреси — лише сайт і перша частина шляху, без параметрів. Набраного тексту, паролів і вмісту сторінок
//! немає. Приватні й гостьові вікна не записуються ніколи.

use std::{
  fs,
  path::PathBuf,
  sync::atomic::{AtomicBool, Ordering},
};

use tauri::{AppHandle, Manager, Url};

/// Ціль записів журналу: за нею logging.rs відділяє їх від звичайного.
pub const TARGET: &str = "diagnostics";
/// Файл-позначка «увімкнено» в локальній теці даних: стан треба знати ще до першого вікна.
const MARK: &str = "diagnostics-on";
/// Найдовший запис зі сторінки.
const TEXT_LIMIT: usize = 500;

static ENABLED: AtomicBool = AtomicBool::new(false);

fn mark(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(app.path().app_local_data_dir().map_err(|error| error.to_string())?.join(MARK))
}

/// Викликається при запуску, до першої сторінки.
pub fn start(app: &AppHandle) {
  if mark(app).is_ok_and(|mark| mark.exists()) {
    ENABLED.store(true, Ordering::Relaxed);
    log::info!(target: TARGET, "— Astra Browser {} запущено —", app.package_info().version);
  }
}

/// Чи записувати події сторінки `label`.
pub fn records(label: &str) -> bool {
  ENABLED.load(Ordering::Relaxed) && !is_private(label)
}

/// Мітка сторінки — page-{вікно}-{номер}, а приватні й гостьові вікна звуться private-… і guest-….
fn is_private(label: &str) -> bool {
  label
    .strip_prefix(crate::pages::PAGE_PREFIX)
    .is_some_and(|window| window.starts_with("private-") || window.starts_with("guest-"))
}

/// Подія сторінки. `text` складається, лише якщо журнал увімкнено.
pub fn note(label: &str, text: impl FnOnce() -> String) {
  if records(label) {
    log::info!(target: TARGET, "{label} {}", clean(&text()));
  }
}

/// Один рядок без керівних символів (сторінка не допише в журнал чужих рядків) і не довший за TEXT_LIMIT.
fn clean(text: &str) -> String {
  text.chars().map(|char| if char.is_control() { ' ' } else { char }).take(TEXT_LIMIT).collect()
}

/// Команда інтерфейсу сторінці (ipc.rs): назва й лише ті аргументи, в яких немає нічого особистого.
pub fn command(name: &str, args: &serde_json::Value) {
  const SAFE: [&str; 8] = ["visible", "background", "muted", "scale", "tab", "delta", "bounds", "hard"];
  if !name.starts_with("page_") {
    return;
  }
  let Some(label) = args.get("label").and_then(serde_json::Value::as_str) else {
    return;
  };
  note(label, || {
    let args = SAFE.iter().filter_map(|key| args.get(key).map(|value| format!(" {key}={value}"))).collect::<String>();
    format!("команда {name}{args}")
  });
}

/// Запис зі скрипта сторінки (diagnostics-page.js).
pub fn page_message(label: &str, message: &serde_json::Value) {
  if let Some(text) = message.get("text").and_then(serde_json::Value::as_str) {
    note(label, || text.to_string());
  }
}

/// Скрипт сторінки з її токеном.
pub fn page_script(token: &str) -> String {
  format!("({})({});", include_str!("diagnostics-page.js"), serde_json::Value::from(token))
}

/// Адреса для журналу: сайт і перша частина шляху. У шматків відео YouTube — ще й технічні мітки, за якими їх
/// розрізняють правила блокувальника.
pub fn short_url(url: &str) -> String {
  const VIDEO_KEYS: [&str; 5] = ["expire", "itag", "ctier", "oad", "sabr"];
  let Ok(url) = Url::parse(url) else {
    return "?".into();
  };
  let host = url.host_str().unwrap_or(url.scheme());
  let path = url.path_segments().and_then(|mut parts| parts.next()).unwrap_or_default();
  let mut short = format!("{host}/{}", path.chars().take(40).collect::<String>());
  if host.ends_with(".googlevideo.com") {
    for (key, value) in url.query_pairs().filter(|(key, _)| VIDEO_KEYS.contains(&key.as_ref())) {
      short.push_str(&format!(" {key}={}", value.chars().take(12).collect::<String>()));
    }
  }
  short
}

/// Запити сторінки, що не вдалися: відмова сервера (403, 404…) чи мережі (ERR_…). Їх каже сам Chromium — тими ж
/// повідомленнями, що й у консолі розробника. Відсічене блокувальником (webview2::respond) записує він сам.
#[cfg(windows)]
pub fn watch_network(webview: &tauri::Webview) -> tauri::Result<()> {
  use webview2_com::{take_pwstr, DevToolsProtocolEventReceivedEventHandler};
  use windows_core::{w, PWSTR};

  let label = webview.label().to_string();
  webview.with_webview(move |platform| {
    let watch = || -> windows_core::Result<()> {
      let core = crate::webview2::core(&platform)?;
      let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
        if let Some(args) = args {
          let mut json = PWSTR::null();
          unsafe { args.ParameterObjectAsJson(&mut json)? };
          if let Some(text) = failed_request(&take_pwstr(json)) {
            note(&label, || text);
          }
        }
        Ok(())
      }));
      let mut token = 0;
      unsafe {
        core.GetDevToolsProtocolEventReceiver(w!("Log.entryAdded"))?.add_DevToolsProtocolEventReceived(&handler, &mut token)?
      };
      crate::webview2::devtools(&core, "Log.enable", "{}", |_| ())
    };
    if let Err(error) = watch() {
      log::warn!("diagnostics: не вдалося стежити за запитами: {error}");
    }
  })
}

/// Запис Chromium (Log.entryAdded) про невдалий запит; None — це не він або його відсік блокувальник.
#[cfg_attr(not(windows), allow(dead_code))]
fn failed_request(json: &str) -> Option<String> {
  let event: serde_json::Value = serde_json::from_str(json).ok()?;
  let entry = event.get("entry")?;
  let field = |key: &str| entry.get(key).and_then(serde_json::Value::as_str).unwrap_or_default();
  let text = field("text");
  if field("source") != "network" || field("level") != "error" || text.contains("(Blocked)") {
    return None;
  }
  let reason = text.strip_prefix("Failed to load resource: ").unwrap_or(text);
  Some(format!("запит не вдався: {} — {}", short_url(field("url")), reason.chars().take(120).collect::<String>()))
}

#[tauri::command]
#[specta::specta]
pub fn diagnostics_enabled() -> bool {
  ENABLED.load(Ordering::Relaxed)
}

/// Вмикає чи вимикає журнал. Скрипт сторінки дістають вкладки, відкриті після цього.
#[tauri::command]
#[specta::specta]
pub fn diagnostics_set_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
  let mark = mark(&app)?;
  if enabled {
    if let Some(dir) = mark.parent() {
      fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    fs::write(&mark, "").map_err(|error| error.to_string())?;
  } else if mark.exists() {
    fs::remove_file(&mark).map_err(|error| error.to_string())?;
  }
  log::info!(target: TARGET, "— журнал {} —", if enabled { "увімкнено" } else { "вимкнено" });
  ENABLED.store(enabled, Ordering::Relaxed);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn private_and_guest_windows_are_never_recorded() {
    assert!(is_private("page-private-1-2"));
    assert!(is_private("page-guest-1-2"));
    assert!(!is_private("page-main-3"));
  }

  #[test]
  fn addresses_lose_everything_personal() {
    assert_eq!(short_url("https://mail.example.com/inbox/42?token=secret#top"), "mail.example.com/inbox");
    assert_eq!(
      short_url("https://rr1---sn-x.googlevideo.com/videoplayback?expire=1798070400&ip=1.2.3.4&itag=251"),
      "rr1---sn-x.googlevideo.com/videoplayback expire=1798070400 itag=251"
    );
    assert_eq!(short_url("not a url"), "?");
  }

  #[test]
  fn only_real_request_failures_are_written() {
    let entry = |source: &str, text: &str| {
      serde_json::json!({ "entry": { "source": source, "level": "error", "text": text, "url": "https://a.example/v/1?k=1" } })
        .to_string()
    };
    assert_eq!(
      failed_request(&entry("network", "Failed to load resource: net::ERR_NAME_NOT_RESOLVED")).as_deref(),
      Some("запит не вдався: a.example/v — net::ERR_NAME_NOT_RESOLVED")
    );
    assert_eq!(
      failed_request(&entry("network", "Failed to load resource: the server responded with a status of 403 (Blocked)")),
      None
    );
    assert_eq!(failed_request(&entry("security", "Mixed content")), None);
  }

  #[test]
  fn a_page_cannot_forge_lines() {
    assert_eq!(clean("a\r\n[ERROR] b"), "a  [ERROR] b");
    assert_eq!(clean(&"я".repeat(TEXT_LIMIT + 5)).chars().count(), TEXT_LIMIT);
  }
}
