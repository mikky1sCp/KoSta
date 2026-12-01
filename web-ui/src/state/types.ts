// Внутренние типы состояния приложения (не часть API-контракта).
import type { UiMessage } from '../types';

/** Активная сессия: токен и данные входа, которые нужны оболочке. */
export interface Session {
  token: string;
  userId: number;
  phone: string;
  /** Сохранять ли сессию в localStorage («Запомнить меня»). */
  persist: boolean;
}

/** Какое модальное окно открыто поверх оболочки. */
export type ModalKind = 'new-chat' | 'new-group' | 'info' | 'profile';

/** Лайтбокс показывает уже скачанный blob-url сообщения из ленты. */
export interface LightboxState {
  message: UiMessage;
  url: string;
}
