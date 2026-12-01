// WebSocket-соединение и разбор событий сервера в состояние доменов.
//
// Здесь же живёт подписка на открытый диалог и переподключение: компоненты
// об этом ничего не знают, они получают только `wsStatus`.
import { useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ToastApi } from '../hooks/useToasts';
import type { NotificationsApi } from '../hooks/useNotifications';
import type {
  ChatDetails,
  ChatItem,
  Me,
  UiMessage,
  WsStatus,
} from '../types';
import {
  WsClient,
  getWebSocketUrl,
  type WsEvent,
} from '../ws';
import {
  appendIncomingMessage,
  applyIncomingMessage,
} from './helpers';
import type { Session } from './types';
import { messagePreview } from '../utils/media';

export interface UseRealtimeOptions {
  session: Session | null;
  wsRef: MutableRefObject<WsClient | null>;
  meRef: MutableRefObject<Me | null>;
  chatsRef: MutableRefObject<ChatItem[]>;
  activeChatId: number | null;
  activeChatIdRef: MutableRefObject<number | null>;
  /** Куда звонить при 401: обработчик истечения сессии. */
  onUnauthorizedRef: MutableRefObject<() => void>;
  setMessages: Dispatch<SetStateAction<UiMessage[]>>;
  setChats: Dispatch<SetStateAction<ChatItem[]>>;
  setDetails: Dispatch<SetStateAction<ChatDetails | null>>;
  setActiveChatId: Dispatch<SetStateAction<number | null>>;
  setReplyTo: Dispatch<SetStateAction<UiMessage | null>>;
  setEditing: Dispatch<SetStateAction<UiMessage | null>>;
  setPinnedMessage: Dispatch<SetStateAction<UiMessage | null>>;
  applyChatState: (chat: ChatItem) => void;
  scheduleMarkRead: (chatId: number) => void;
  refreshChats: (options?: { silent?: boolean }) => Promise<void>;
  noteTyping: (userId: number, typing: boolean) => void;
  resetTypingSending: () => void;
  notifications: NotificationsApi;
  toast: ToastApi;
}

/** Статус соединения: единственное, что нужно оболочке от этого модуля. */
export function useRealtime({
  session,
  wsRef,
  meRef,
  chatsRef,
  activeChatId,
  activeChatIdRef,
  onUnauthorizedRef,
  setMessages,
  setChats,
  setDetails,
  setActiveChatId,
  setReplyTo,
  setEditing,
  setPinnedMessage,
  applyChatState,
  scheduleMarkRead,
  refreshChats,
  noteTyping,
  resetTypingSending,
  notifications,
  toast,
}: UseRealtimeOptions): { wsStatus: WsStatus } {
  const [wsStatus, setWsStatus] = useState<WsStatus>('offline');
  // Обработчик событий пересоздаётся каждый рендер, а сокет держит ссылку на
  // него — поэтому храним актуальную версию в ref.
  const wsEventRef = useRef<(event: WsEvent) => void>(() => {});

  const handleWsEvent = (event: WsEvent) => {
    switch (event.type) {
      case 'new_message': {
        const incoming = event.payload;
        if (!Number.isFinite(incoming.id) || incoming.id <= 0) {
          return;
        }
        const myUserId = meRef.current?.user_id ?? null;
        const dialogId = incoming.dialog_id ?? activeChatIdRef.current;
        if (dialogId === null) {
          return;
        }
        const isOutgoing =
          myUserId !== null ? incoming.sender_id === myUserId : incoming.is_outgoing;
        const uiMessage: UiMessage = {
          ...incoming,
          is_outgoing: isOutgoing,
          pending: false,
        };
        const isActive = dialogId === activeChatIdRef.current;

        if (isActive) {
          setMessages((current) => appendIncomingMessage(current, uiMessage));
          if (!isOutgoing) {
            scheduleMarkRead(dialogId);
          }
        }

        // Уведомление и звук — только для входящих: свои сообщения
        // пользователь и так видит. Замьюченные чаты молчат.
        if (!isOutgoing) {
          const chat = chatsRef.current.find((item) => item.id === dialogId);
          if (!chat?.muted) {
            notifications.ping();
            notifications.notify(chat?.title ?? 'KoSta', messagePreview(uiMessage), () => {
              setActiveChatId(dialogId);
            });
          }
        }

        if (!chatsRef.current.some((chat) => chat.id === dialogId)) {
          void refreshChats({ silent: true });
        } else {
          setChats((current) =>
            applyIncomingMessage(current, dialogId, uiMessage, isActive),
          );
        }
        break;
      }

      case 'typing': {
        const { dialog_id, user_id, typing } = event.payload;
        if (dialog_id !== activeChatIdRef.current) {
          return;
        }
        if (user_id === meRef.current?.user_id) {
          return;
        }
        noteTyping(user_id, typing);
        break;
      }

      case 'user_status': {
        const { user_id, status } = event.payload;
        const online = status === 0;
        setChats((current) =>
          current.map((chat) =>
            chat.other_user_id === user_id ? { ...chat, is_online: online } : chat,
          ),
        );
        setDetails((current) =>
          current
            ? {
                ...current,
                participants: current.participants.map((participant) =>
                  participant.user_id === user_id
                    ? { ...participant, is_online: online }
                    : participant,
                ),
              }
            : current,
        );
        break;
      }

      case 'messages_read': {
        const { dialog_id, reader_id } = event.payload;
        if (
          dialog_id === activeChatIdRef.current &&
          reader_id !== meRef.current?.user_id
        ) {
          setMessages((current) =>
            current.map((message) =>
              message.is_outgoing && !message.read
                ? { ...message, read: true, delivered: true }
                : message,
            ),
          );
        }
        break;
      }

      case 'message_edited': {
        const { dialog_id, message_id, text, edited_at } = event.payload;
        if (dialog_id !== activeChatIdRef.current) {
          // Лента не открыта: актуальный текст придёт с историей при открытии.
          break;
        }
        setMessages((current) =>
          current.map((message) =>
            message.id === message_id
              ? { ...message, text, edited_at }
              : message,
          ),
        );
        break;
      }

      case 'message_deleted': {
        const { dialog_id, message_id } = event.payload;
        setReplyTo((current) => (current?.id === message_id ? null : current));
        setEditing((current) => (current?.id === message_id ? null : current));
        if (dialog_id !== activeChatIdRef.current) {
          break;
        }
        setMessages((current) =>
          current.filter((message) => message.id !== message_id),
        );
        break;
      }

      case 'message_reactions': {
        const { dialog_id, message_id, reactions } = event.payload;
        if (dialog_id !== activeChatIdRef.current) {
          break;
        }
        setMessages((current) =>
          current.map((item) => {
            if (item.id !== message_id) {
              return item;
            }
            // Сервер присылает только счётчики: свой флаг «me» сохраняем.
            const previous = new Map(
              item.reactions.map((reaction) => [reaction.emoji, reaction.me]),
            );
            return {
              ...item,
              reactions: reactions.map((reaction) => ({
                emoji: reaction.emoji,
                count: reaction.count,
                me: previous.get(reaction.emoji) ?? false,
              })),
            };
          }),
        );
        break;
      }

      case 'dialog_pinned': {
        const { dialog_id, message } = event.payload;
        if (dialog_id !== activeChatIdRef.current) {
          break;
        }
        setPinnedMessage(message ? { ...message, pending: false } : null);
        break;
      }

      case 'chat_state': {
        const { chat } = event.payload;
        applyChatState(chat);
        // Если это открытый чат, обновляем и карточку деталей.
        if (activeChatIdRef.current === chat.id) {
          setDetails((current) => (current ? { ...current, chat } : current));
        }
        break;
      }

      case 'chat_deleted': {
        const { dialog_id } = event.payload;
        setChats((current) => current.filter((chat) => chat.id !== dialog_id));
        setActiveChatId((current) => (current === dialog_id ? null : current));
        break;
      }

      case 'error':
        toast.error(event.payload.error || 'Ошибка соединения');
        break;

      case 'connected':
      case 'subscribed':
        break;
    }
  };

  useEffect(() => {
    wsEventRef.current = handleWsEvent;
  });

  // Соединение живёт ровно столько, сколько жива сессия.
  useEffect(() => {
    if (!session) {
      setWsStatus('offline');
      return;
    }
    const client = new WsClient({
      url: getWebSocketUrl(),
      token: session.token,
      handlers: {
        onStatus: setWsStatus,
        onEvent: (event) => wsEventRef.current(event),
        onAuthFailed: () => onUnauthorizedRef.current(),
      },
    });
    wsRef.current = client;
    client.connect();
    return () => {
      client.close();
      if (wsRef.current === client) {
        wsRef.current = null;
      }
      setWsStatus('offline');
    };
  }, [session, onUnauthorizedRef, wsRef]);

  // Подписка на открытый диалог: сервер присылает события только по нему.
  useEffect(() => {
    if (activeChatId !== null && wsStatus === 'connected') {
      wsRef.current?.subscribe(activeChatId);
    }
  }, [activeChatId, wsStatus, wsRef]);

  // Связь оборвалась — «печатает…» отправлять больше некуда.
  useEffect(() => {
    if (wsStatus !== 'connected') {
      resetTypingSending();
    }
  }, [wsStatus, resetTypingSending]);

  return { wsStatus };
}
