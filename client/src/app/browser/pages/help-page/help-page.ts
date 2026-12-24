import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { getTauriVersion, getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { commands } from '../../../bindings';
import { SHORTCUTS } from '../internal-pages';
import { translate, TranslatePipe } from '../../../shared/i18n/i18n';
import { UiIcon } from '../../../shared/ui-icon/ui-icon';
import { UiSwitch } from '../../../shared/ui-switch/ui-switch';
import { LegalDialog } from '../../../legal/legal-dialog/legal-dialog';

@Component({
  imports: [LegalDialog, TranslatePipe, UiIcon, UiSwitch],
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-help-page',
  styleUrls: ['../internal-page.scss', './help-page.scss'],
  templateUrl: './help-page.html',
})
export class HelpPage {
  protected readonly shortcuts = SHORTCUTS;

  // Версії відомі лише всередині Tauri; у звичайному браузері (ng serve) їх немає.
  protected readonly appVersion = signal<string | null>(null);
  protected readonly tauriVersion = signal<string | null>(null);

  /** Журнал помилок є лише в застосунку (server/src/logging.rs). */
  protected readonly inApp = isTauri();
  protected readonly logError = signal<string | null>(null);
  /** Докладний журнал (server/src/diagnostics.rs) — вимкнений, доки його не ввімкне користувач. */
  protected readonly diagnostics = signal(false);

  /** WebView2 — це Chromium; його версію видно з User-Agent. */
  protected readonly engineVersion = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? null;

  constructor() {
    if (isTauri()) {
      void getVersion().then((version) => this.appVersion.set(version));
      void getTauriVersion().then((version) => this.tauriVersion.set(version));
      commands
        .diagnosticsEnabled()
        .then((enabled) => this.diagnostics.set(enabled))
        .catch(() => undefined);
    }
  }

  protected async setDiagnostics(enabled: boolean): Promise<void> {
    this.logError.set(null);
    this.diagnostics.set(enabled);
    try {
      await commands.diagnosticsSetEnabled(enabled);
    } catch {
      this.diagnostics.set(!enabled);
      this.logError.set(translate('Не вдалося змінити докладний журнал.'));
    }
  }

  /** Файл журналу — у Провіднику, щоб його можна було надіслати. */
  protected async openLog(): Promise<void> {
    this.logError.set(null);
    try {
      await commands.appOpenLogs();
    } catch {
      this.logError.set(translate('Не вдалося відкрити теку з журналом.'));
    }
  }
}
