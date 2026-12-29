//! Сон фонових вкладок. Сторінку, якої давно не відкривали, інтерфейс просить приспати: її скрипти зупиняються, а
//! пам'ять звільняється (page_events::suspend).
//!
//! Вкладки одного сайту мають спільне сховище (IndexedDB) і замки. Сплячій WebView2 однаково доставляє новини про зміни
//! в базі, вона починає читати її, а дочитати не може — і база лишається замкненою для решти: відео на YouTube не
//! починалося, поки спала інша вкладка YouTube. Тому вкладки сайту (з усіх вікон) засинають лише всі разом, а
//! прокидаються, щойно хоч одну з них відкрито.

use std::{
  collections::HashMap,
  sync::{LazyLock, Mutex},
  time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Webview};

#[cfg(target_os = "linux")]
use crate::gtk_page as events;
#[cfg(windows)]
use crate::page_events as events;
use crate::pages::{receive, PAGE_PREFIX};

/// Скільки діє прохання приспати вкладку: інтерфейс повторює його щохвилини, а згорнуте вікно — трохи рідше.
const DUE_FOR: Duration = Duration::from_secs(3 * 60);

static TABS: LazyLock<Mutex<Tabs>> = LazyLock::new(Mutex::default);

/// Вкладка заснула чи прокинулася.
#[derive(Clone, Serialize)]
struct SleepEvent {
  label: String,
  sleeping: bool,
}

#[derive(Default)]
struct Tabs {
  /// Коли інтерфейс востаннє просив приспати вкладку (мітка).
  due: HashMap<String, Instant>,
  /// Сплячі вкладки: мітка → сайт.
  asleep: HashMap<String, String>,
}

impl Tabs {
  /// Вкладці `label` пора спати. Повертає вкладки, які час приспати (і вважає їх сплячими): усі ще не сплячі вкладки
  /// сайту серед відкритих `open` (мітка, сайт), якщо спати пора кожній із них; інакше — жодної.
  fn request(&mut self, label: &str, site: &str, open: &[(String, String)], now: Instant) -> Vec<String> {
    // Закритих вкладок (і цілих вікон) уже немає.
    self.due.retain(|tab, _| open.iter().any(|(label, _)| label == tab));
    self.asleep.retain(|tab, _| open.iter().any(|(label, _)| label == tab));
    self.due.insert(label.to_string(), now);
    let awake = open.iter().filter(|(tab, of)| of == site && !self.asleep.contains_key(tab)).map(|(tab, _)| tab.clone());
    let awake: Vec<_> = awake.collect();
    if !awake.iter().all(|tab| self.due.get(tab).is_some_and(|asked| now.duration_since(*asked) < DUE_FOR)) {
      return Vec::new();
    }
    self.asleep.extend(awake.iter().map(|tab| (tab.clone(), site.to_string())));
    awake
  }

  /// Сплячі вкладки сайту, які тепер не сплять.
  fn wake(&mut self, site: &str) -> Vec<String> {
    let labels: Vec<_> = self.asleep.iter().filter(|(_, of)| *of == site).map(|(label, _)| label.clone()).collect();
    self.asleep.retain(|_, of| of != site);
    labels
  }

  fn forget(&mut self, label: &str) {
    self.due.remove(label);
    self.asleep.remove(label);
  }
}

/// Вкладки, що ділять сховище: у Windows — з одним origin. Решта (файли, картинки зі сторінок) — кожна сама по собі, як
/// і всі вкладки на Linux: WebKitGTK сторінок не заморожує, і сплячі там нікого не зупиняють.
fn site(webview: &Webview) -> String {
  let origin = webview.url().ok().filter(|_| cfg!(windows)).map(|url| url.origin());
  match origin {
    Some(origin) if origin.is_tuple() => origin.ascii_serialization(),
    _ => webview.label().to_string(),
  }
}

/// Інтерфейс просить приспати приховану вкладку. Засне вона разом із рештою вкладок свого сайту, коли пора буде й їм
/// (подія page://sleep).
pub async fn request(webview: Webview) -> Result<(), String> {
  let app = webview.app_handle();
  let own = site(&webview);
  let pages = app.webviews().into_values().filter(|page| page.label().starts_with(PAGE_PREFIX));
  let open: Vec<_> = pages.map(|page| (page.label().to_string(), site(&page))).collect();
  let labels = TABS.lock().map_err(|error| error.to_string())?.request(webview.label(), &own, &open, Instant::now());

  let mut answers = Vec::new();
  for page in labels.iter().filter_map(|label| app.get_webview(label)) {
    let (reply, answer) = std::sync::mpsc::channel();
    let _ = events::suspend(&page, reply);
    answers.push(answer);
  }
  let mut asleep = true;
  for answer in answers {
    asleep &= matches!(receive(answer).await, Ok(Ok(true)));
  }
  if !asleep {
    // Хоч одна не заснула (грає звук, її саме відкрили) — не сплять і решта.
    wake(app, &own);
    return Ok(());
  }
  for label in labels {
    // Поки засинала, її могли розбудити.
    if TABS.lock().is_ok_and(|tabs| tabs.asleep.contains_key(&label)) {
      notify(app, label, true);
    }
  }
  Ok(())
}

/// Вкладку показано чи вона перейшла на іншу адресу: прокидаються всі вкладки її сайту.
pub fn used(webview: &Webview) {
  if let Ok(mut tabs) = TABS.lock() {
    tabs.due.remove(webview.label());
  }
  wake(webview.app_handle(), &site(webview));
}

fn wake(app: &AppHandle, site: &str) {
  let labels = TABS.lock().map(|mut tabs| tabs.wake(site)).unwrap_or_default();
  for label in labels {
    #[cfg(windows)]
    if let Some(page) = app.get_webview(&label) {
      let _ = events::resume(&page);
    }
    notify(app, label, false);
  }
}

fn notify(app: &AppHandle, label: String, sleeping: bool) {
  if let Some(page) = app.get_webview(&label) {
    let _ = app.emit_to(page.window().label(), "page://sleep", SleepEvent { label, sleeping });
  }
}

/// Вкладку закрито: її мітку може отримати інша.
pub fn forget(label: &str) {
  if let Ok(mut tabs) = TABS.lock() {
    tabs.forget(label);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const YOUTUBE: &str = "https://www.youtube.com";

  fn open(tabs: &[(&str, &str)]) -> Vec<(String, String)> {
    tabs.iter().map(|(label, site)| (label.to_string(), site.to_string())).collect()
  }

  #[test]
  fn tabs_of_a_site_fall_asleep_only_together() {
    let mut tabs = Tabs::default();
    let pages = open(&[("a", YOUTUBE), ("b", YOUTUBE), ("c", "https://github.com")]);
    let now = Instant::now();
    // «b» ще дивляться — «a» не засинає; інший сайт не заважає.
    assert!(tabs.request("a", YOUTUBE, &pages, now).is_empty());
    assert_eq!(tabs.request("c", "https://github.com", &pages, now), ["c"]);
    // Пора й «b» — засинають обидві.
    assert_eq!(tabs.request("b", YOUTUBE, &pages, now + Duration::from_secs(30)), ["a", "b"]);
    assert!(tabs.request("a", YOUTUBE, &pages, now + Duration::from_secs(60)).is_empty());
  }

  #[test]
  fn a_tab_that_is_used_again_keeps_the_others_awake() {
    let mut tabs = Tabs::default();
    let pages = open(&[("a", YOUTUBE), ("b", YOUTUBE)]);
    let now = Instant::now();
    // Інтерфейс просить щохвилини; «b» більше не просить — на ній знову щось грає.
    assert!(tabs.request("b", YOUTUBE, &pages, now).is_empty());
    assert!(tabs.request("a", YOUTUBE, &pages, now + Duration::from_secs(10 * 60)).is_empty());
  }

  #[test]
  fn opening_one_tab_wakes_the_whole_site() {
    let mut tabs = Tabs::default();
    let pages = open(&[("a", YOUTUBE), ("b", YOUTUBE), ("c", "https://github.com")]);
    let now = Instant::now();
    for (label, site) in &pages {
      tabs.request(label, site, &pages, now);
    }
    let mut woken = tabs.wake(YOUTUBE);
    woken.sort();
    assert_eq!(woken, ["a", "b"]);
    assert!(tabs.wake(YOUTUBE).is_empty());
    assert_eq!(tabs.wake("https://github.com"), ["c"]);
    // Прокинулися через «b», і лише «a» ще пора спати: «b» щойно відкрили.
    tabs.forget("b");
    assert!(tabs.request("a", YOUTUBE, &pages, now).is_empty());
  }

  #[test]
  fn a_closed_tab_does_not_count() {
    let mut tabs = Tabs::default();
    let now = Instant::now();
    assert_eq!(tabs.request("a", YOUTUBE, &open(&[("a", YOUTUBE)]), now), ["a"]);
    tabs.forget("a");
    // Мітка дісталася новій вкладці — вона не спить.
    assert!(tabs.request("b", YOUTUBE, &open(&[("a", YOUTUBE), ("b", YOUTUBE)]), now).is_empty());
  }
}
