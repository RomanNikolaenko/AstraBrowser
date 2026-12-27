import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { TranslatePipe, tr } from '../../shared/i18n/i18n';
import { UiIcon } from '../../shared/ui-icon/ui-icon';
import { Popover } from '../popover/popover';

/** Що зробити з паралельним переглядом: роз'єднати, поміняти половини, поставити інакше, закрити одну з них. */
export type SplitAction = 'separate' | 'swap' | 'arrange' | 'close-first' | 'close-second';

interface SplitMenuItem {
  readonly action: SplitAction;
  readonly icon: string;
  readonly label: string;
}

/** Меню кнопки паралельного перегляду біля адресного рядка, як у Chrome. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TranslatePipe, Popover, UiIcon],
  selector: 'app-split-menu',
  styleUrl: './split-menu.scss',
  templateUrl: './split-menu.html',
})
export class SplitMenu {
  /** Половини одна над одною, а не поряд. */
  readonly stacked = input.required<boolean>();
  readonly action = output<SplitAction>();

  protected readonly items = computed<readonly SplitMenuItem[]>(() => {
    const stacked = this.stacked();
    return [
      { action: 'separate', icon: 'window', label: tr('Роз’єднати половини') },
      { action: 'swap', icon: 'swap', label: tr('Поміняти половини місцями') },
      stacked
        ? { action: 'arrange', icon: 'split-left', label: tr('Поставити половини поряд') }
        : { action: 'arrange', icon: 'split-top', label: tr('Поставити одну над одною') },
      { action: 'close-first', icon: 'close', label: stacked ? tr('Закрити верхню половину') : tr('Закрити ліву половину') },
      { action: 'close-second', icon: 'close', label: stacked ? tr('Закрити нижню половину') : tr('Закрити праву половину') },
    ];
  });
}
