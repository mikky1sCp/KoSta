// Чистые функции над списками чатов и сообщений.
//
// Здесь нет ни React, ни сети: только преобразования массивов, поэтому эти
// правила (порядок чатов, склейка истории, дедупликация эха) можно проверять
// и переиспользовать отдельно от компонентов.
import type { ChatItem, Message, UiMessage } from '../types';
import { messagePreview } from '../utils/media';

/** Закреплённые чаты всегда наверху, внутри групп — по последнему сообщению. */
export function sortChats(chats: ChatItem[]): ChatItem[] {
  return [...chats].sort((left, right) => {
    if (left.pinned !== right.pinned) {
      return left.pinned ? -1 : 1;
    }
    return (right.last_timestamp ?? 0) - (left.last_timestamp ?? 0);
  });
}

/** Сообщение из API в состоянии ленты: серверные сообщения не «в пути». */
export function toUiMessage(message: Message): UiMessage {
  return { ...message, pending: false };
}

/**
 * История приходит «новые сверху», но у сообщений одного второго timestamp
 * порядок в SQL может быть произвольным. Для отображения сортируем сами:
 * по времени, затем по id (стабильно и без дублей между страницами).
 */
export function sortMessagesAscending(messages: Message[]): Message[] {
  return [...messages].sort(
    (left, right) => left.timestamp - right.timestamp || left.id - right.id,
  );
}

/**
 * Склеиваем историю с сообщениями, пришедшими по WS, пока она грузилась:
 * событие может опередить ответ истории, терять такие сообщения нельзя.
 */
export function mergeHistory(
  history: Message[],
  current: UiMessage[],
): UiMessage[] {
  const byId = new Map<number, UiMessage>();
  for (const message of sortMessagesAscending(history)) {
    byId.set(message.id, toUiMessage(message));
  }
  for (const message of current) {
    byId.set(message.id, message);
  }
  return [...byId.values()].sort(
    (left, right) => left.timestamp - right.timestamp || left.id - right.id,
  );
}

/** Обновляет «последнее сообщение» чата и переставляет список. */
export function bumpChat(
  chats: ChatItem[],
  chatId: number,
  lastMessage: string,
  lastTimestamp: number,
): ChatItem[] {
  const index = chats.findIndex((chat) => chat.id === chatId);
  if (index === -1) {
    return chats;
  }
  const next = [...chats];
  next[index] = {
    ...next[index],
    last_message: lastMessage,
    last_timestamp: lastTimestamp,
  };
  return sortChats(next);
}

/** Применяет входящее сообщение к строке списка чатов (превью и счётчик). */
export function applyIncomingMessage(
  chats: ChatItem[],
  dialogId: number,
  message: UiMessage,
  isActive: boolean,
): ChatItem[] {
  const index = chats.findIndex((chat) => chat.id === dialogId);
  if (index === -1) {
    return chats;
  }
  const current = chats[index];
  const next = [...chats];
  next[index] = {
    ...current,
    last_message: messagePreview(message),
    last_timestamp: message.timestamp,
    unread_count: isActive
      ? 0
      : message.is_outgoing
        ? current.unread_count
        : current.unread_count + 1,
  };
  return sortChats(next);
}

/** Оптимистичное сообщение заменяется серверным по эху new_message. */
export function appendIncomingMessage(
  messages: UiMessage[],
  incoming: UiMessage,
): UiMessage[] {
  if (messages.some((message) => message.id === incoming.id)) {
    return messages;
  }
  if (incoming.is_outgoing) {
    let pendingIndex = -1;
    for (let index = 0; index < messages.length; index += 1) {
      const candidate = messages[index];
      if (
        candidate.pending &&
        candidate.text === incoming.text &&
        candidate.sender_id === incoming.sender_id
      ) {
        pendingIndex = index;
        break;
      }
    }
    if (pendingIndex !== -1) {
      const next = [...messages];
      next[pendingIndex] = incoming;
      return next;
    }
  }
  return [...messages, incoming];
}
