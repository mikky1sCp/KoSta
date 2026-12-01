// Домен ленты сообщений открытого чата: история, отправка, вложения, правка,
// удаление, реакции, закрепление и переход к сообщению.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { Api } from '../api';
import { ApiError } from '../api';
import type { ToastApi } from '../hooks/useToasts';
import type { ChatDetails, ChatItem, Me, UiMessage } from '../types';
import { getErrorMessage } from '../utils/errors';
import { downloadMedia, messagePreview } from '../utils/media';
import type { WsClient } from '../ws';
import {
  appendIncomingMessage,
  applyIncomingMessage,
  bumpChat,
  mergeHistory,
  sortMessagesAscending,
  toUiMessage,
} from './helpers';
import type { LightboxState, Session } from './types';

/** Сколько сообщений подгружаем за страницу истории. */
const PAGE_SIZE = 50;

export interface UseMessagesOptions {
  api: Api;
  toast: ToastApi;
  session: Session | null;
  wsRef: MutableRefObject<WsClient | null>;
  activeChatId: number | null;
  activeChatIdRef: MutableRefObject<number | null>;
  chatsRef: MutableRefObject<ChatItem[]>;
  meRef: MutableRefObject<Me | null>;
  setChats: Dispatch<SetStateAction<ChatItem[]>>;
  setDetails: Dispatch<SetStateAction<ChatDetails | null>>;
  markChatRead: (chatId: number) => void;
  refreshChats: (options?: { silent?: boolean }) => Promise<void>;
  stopTyping: () => void;
  clearTyping: () => void;
}

export interface MessagesState {
  messages: UiMessage[];
  messagesRef: MutableRefObject<UiMessage[]>;
  setMessages: Dispatch<SetStateAction<UiMessage[]>>;
  historyLoading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  replyTo: UiMessage | null;
  setReplyTo: Dispatch<SetStateAction<UiMessage | null>>;
  replyToRef: MutableRefObject<UiMessage | null>;
  editing: UiMessage | null;
  setEditing: Dispatch<SetStateAction<UiMessage | null>>;
  pinnedMessage: UiMessage | null;
  setPinnedMessage: Dispatch<SetStateAction<UiMessage | null>>;
  pinnedMessageRef: MutableRefObject<UiMessage | null>;
  unreadDividerMessageId: number | null;
  scrollToMessageId: number | null;
  setScrollToMessageId: Dispatch<SetStateAction<number | null>>;
  lightbox: LightboxState | null;
  setLightbox: Dispatch<SetStateAction<LightboxState | null>>;
  handleSend: (rawText: string) => boolean;
  handleUpload: (
    file: File,
    caption: string,
    onProgress: (percent: number) => void,
  ) => Promise<boolean>;
  handleMediaDownload: (message: UiMessage) => Promise<void>;
  handleCopyMessage: (message: UiMessage) => void;
  handleReplyMessage: (message: UiMessage) => void;
  handleEditMessage: (message: UiMessage) => void;
  handleCancelReply: () => void;
  handleCancelEdit: () => void;
  handleEditSubmit: (text: string) => void;
  handleDeleteMessage: (message: UiMessage) => void;
  handleToggleReaction: (message: UiMessage, emoji: string) => void;
  handleTogglePin: (message: UiMessage) => void;
  handleOpenImage: (message: UiMessage, url: string) => void;
  closeLightbox: () => void;
  handleLoadMore: () => Promise<boolean>;
  reset: () => void;
}

export function useMessages({
  api,
  toast,
  session,
  wsRef,
  activeChatId,
  activeChatIdRef,
  chatsRef,
  meRef,
  setChats,
  setDetails,
  markChatRead,
  refreshChats,
  stopTyping,
  clearTyping,
}: UseMessagesOptions): MessagesState {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [replyTo, setReplyTo] = useState<UiMessage | null>(null);
  const [editing, setEditing] = useState<UiMessage | null>(null);
  const [pinnedMessage, setPinnedMessage] = useState<UiMessage | null>(null);
  const [unreadDividerMessageId, setUnreadDividerMessageId] = useState<
    number | null
  >(null);
  const [scrollToMessageId, setScrollToMessageId] = useState<number | null>(
    null,
  );
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const messagesRef = useRef<UiMessage[]>([]);
  const replyToRef = useRef<UiMessage | null>(null);
  const pinnedMessageRef = useRef<UiMessage | null>(null);
  const loadingMoreRef = useRef(false);
  const pendingMessageIdRef = useRef(0);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    replyToRef.current = replyTo;
  }, [replyTo]);

  useEffect(() => {
    pinnedMessageRef.current = pinnedMessage;
  }, [pinnedMessage]);

  // Лайтбокс, ответ и правка относятся к сообщению конкретного чата.
  useEffect(() => {
    setLightbox(null);
    setReplyTo(null);
    setEditing(null);
    setPinnedMessage(null);
  }, [activeChatId]);

  const handleSend = useCallback(
    (rawText: string): boolean => {
      const text = rawText.trim();
      if (!text) {
        return false;
      }
      const chatId = activeChatIdRef.current;
      if (chatId === null) {
        return false;
      }
      const client = wsRef.current;
      if (!client?.isConnected()) {
        toast.error('Нет соединения с сервером — сообщение не отправлено');
        return false;
      }

      const replyTarget = replyToRef.current;
      pendingMessageIdRef.current += 1;
      const timestamp = Math.floor(Date.now() / 1000);
      const pending: UiMessage = {
        id: -pendingMessageIdRef.current,
        sender_id: meRef.current?.user_id ?? 0,
        text,
        timestamp,
        is_outgoing: true,
        read: false,
        delivered: false,
        media_name: null,
        media_type: null,
        media_size: null,
        is_media: false,
        reply_to_id: replyTarget?.id ?? null,
        reply_to_text: replyTarget ? messagePreview(replyTarget) : null,
        reply_to_sender_id: replyTarget?.sender_id ?? null,
        reply_to_is_media: replyTarget?.is_media ?? false,
        edited_at: null,
        reactions: [],
        pending: true,
      };

      if (!client.sendMessage(chatId, text, replyTarget?.id ?? null)) {
        toast.error('Не удалось отправить сообщение');
        return false;
      }
      stopTyping();
      setReplyTo(null);
      setMessages((current) => [...current, pending]);
      setChats((current) => bumpChat(current, chatId, text, timestamp));
      return true;
    },
    [activeChatIdRef, meRef, setChats, stopTyping, toast, wsRef],
  );

  /**
   * Вложение: сервер создаёт сообщение сам (POST /api/chats/{id}/media).
   * Добавляем его в ленту без оптимистичной заглушки; WS-эхо с тем же id
   * потом отфильтруется при дедупликации в appendIncomingMessage.
   */
  const handleUpload = useCallback(
    async (
      file: File,
      caption: string,
      onProgress: (percent: number) => void,
    ): Promise<boolean> => {
      const chatId = activeChatIdRef.current;
      if (chatId === null) {
        return false;
      }
      try {
        const created = await api.uploadMedia(chatId, file, caption, onProgress);
        const myUserId = meRef.current?.user_id ?? null;
        const uiMessage: UiMessage = {
          ...created,
          // Сервер шлёт `is_outgoing: false` в broadcast — ориентируемся на sender_id.
          is_outgoing:
            myUserId !== null ? created.sender_id === myUserId : created.is_outgoing,
          pending: false,
        };
        const isActive = chatId === activeChatIdRef.current;
        if (isActive) {
          setMessages((current) => appendIncomingMessage(current, uiMessage));
        }
        if (!chatsRef.current.some((chat) => chat.id === chatId)) {
          void refreshChats({ silent: true });
        } else {
          setChats((current) =>
            applyIncomingMessage(current, chatId, uiMessage, isActive),
          );
        }
        return true;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
        return false;
      }
    },
    [activeChatIdRef, api, chatsRef, meRef, refreshChats, setChats, toast],
  );

  const handleMediaDownload = useCallback(
    async (message: UiMessage): Promise<void> => {
      try {
        await downloadMedia(api, message);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
      }
    },
    [api, toast],
  );

  const handleCopyMessage = useCallback(
    (message: UiMessage) => {
      const text = message.text.trim();
      if (!text) {
        return;
      }
      void navigator.clipboard
        .writeText(text)
        .then(() => toast.success('Текст скопирован'))
        .catch(() => toast.error('Не удалось скопировать текст'));
    },
    [toast],
  );

  const handleReplyMessage = useCallback((message: UiMessage) => {
    setEditing(null);
    setReplyTo(message);
  }, []);

  const handleEditMessage = useCallback((message: UiMessage) => {
    setReplyTo(null);
    setEditing(message);
  }, []);

  const handleCancelReply = useCallback(() => setReplyTo(null), []);
  const handleCancelEdit = useCallback(() => setEditing(null), []);

  const handleEditSubmit = useCallback(
    (text: string) => {
      const target = editing;
      if (!target) {
        return;
      }
      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      // Оптимистично обновляем ленту; серверное эхо `message_edited`
      // затем перезапишет те же поля (идемпотентно).
      setMessages((current) =>
        current.map((message) =>
          message.id === target.id
            ? { ...message, text: trimmed, edited_at: now }
            : message,
        ),
      );
      setChats((current) =>
        current.map((chat) =>
          chat.id === activeChatIdRef.current && chat.last_message === target.text
            ? { ...chat, last_message: trimmed }
            : chat,
        ),
      );
      setEditing(null);
      void api.editMessage(target.id, trimmed).catch((error) => {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
        // Возвращаем исходный текст, если сервер отказал.
        setMessages((current) =>
          current.map((message) =>
            message.id === target.id
              ? { ...message, text: target.text, edited_at: target.edited_at }
              : message,
          ),
        );
      });
    },
    [activeChatIdRef, api, editing, setChats, toast],
  );

  const handleDeleteMessage = useCallback(
    (message: UiMessage) => {
      if (!window.confirm('Удалить сообщение?')) {
        return;
      }
      setMessages((current) => current.filter((item) => item.id !== message.id));
      setReplyTo((current) => (current?.id === message.id ? null : current));
      setEditing((current) => (current?.id === message.id ? null : current));
      void api.deleteMessage(message.id).catch((error) => {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
        void refreshChats({ silent: true });
      });
    },
    [api, refreshChats, toast],
  );

  const handleToggleReaction = useCallback(
    (message: UiMessage, emoji: string) => {
      if (message.id <= 0) {
        return;
      }
      // Оптимистично переключаем у себя, затем сверяемся с сервером.
      setMessages((current) =>
        current.map((item) => {
          if (item.id !== message.id) {
            return item;
          }
          const existing = item.reactions.find((reaction) => reaction.emoji === emoji);
          if (!existing) {
            return {
              ...item,
              reactions: [...item.reactions, { emoji, count: 1, me: true }],
            };
          }
          if (existing.me) {
            return {
              ...item,
              reactions: item.reactions
                .map((reaction) =>
                  reaction.emoji === emoji
                    ? { ...reaction, count: reaction.count - 1, me: false }
                    : reaction,
                )
                .filter((reaction) => reaction.count > 0),
            };
          }
          return {
            ...item,
            reactions: item.reactions.map((reaction) =>
              reaction.emoji === emoji
                ? { ...reaction, count: reaction.count + 1, me: true }
                : reaction,
            ),
          };
        }),
      );

      void api
        .toggleReaction(message.id, emoji)
        .then((response) => {
          setMessages((current) =>
            current.map((item) =>
              item.id === message.id
                ? { ...item, reactions: response.reactions ?? [] }
                : item,
            ),
          );
        })
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
          void refreshChats({ silent: true });
        });
    },
    [api, refreshChats, toast],
  );

  const handleTogglePin = useCallback(
    (message: UiMessage) => {
      const chatId = activeChatIdRef.current;
      if (chatId === null || message.id <= 0) {
        return;
      }
      const unpin = pinnedMessageRef.current?.id === message.id;
      void api
        .pinMessage(chatId, unpin ? null : message.id)
        .then((response) => {
          setPinnedMessage(
            response.pinned_message
              ? { ...response.pinned_message, pending: false }
              : null,
          );
        })
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
        });
    },
    [activeChatIdRef, api, toast],
  );

  const handleOpenImage = useCallback((message: UiMessage, url: string) => {
    setLightbox({ message, url });
  }, []);

  const closeLightbox = useCallback(() => {
    setLightbox(null);
  }, []);

  const handleLoadMore = useCallback(async (): Promise<boolean> => {
    const chatId = activeChatIdRef.current;
    if (chatId === null || !hasMore || loadingMoreRef.current) {
      return false;
    }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const offset = messagesRef.current.filter((message) => !message.pending).length;
      const page = await api.history(chatId, PAGE_SIZE, offset);
      if (activeChatIdRef.current !== chatId) {
        return false;
      }
      const existingIds = new Set(messagesRef.current.map((message) => message.id));
      const older = sortMessagesAscending(page)
        .filter((message) => !existingIds.has(message.id))
        .map(toUiMessage);
      if (older.length === 0) {
        setHasMore(false);
        return false;
      }
      setMessages((current) => [...older, ...current]);
      setHasMore(page.length >= PAGE_SIZE);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        toast.error(getErrorMessage(error));
      }
      return false;
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [activeChatIdRef, api, hasMore, toast]);

  // ---------- история активного чата ----------

  useEffect(() => {
    if (!session) {
      return;
    }
    if (activeChatId === null) {
      stopTyping();
      clearTyping();
      setMessages([]);
      setDetails(null);
      setUnreadDividerMessageId(null);
      setHistoryLoading(false);
      setHasMore(false);
      setLoadingMore(false);
      loadingMoreRef.current = false;
      return;
    }

    let cancelled = false;
    stopTyping();
    clearTyping();
    setMessages([]);
    setDetails(null);
    setUnreadDividerMessageId(null);
    setHistoryLoading(true);
    setHasMore(false);
    setLoadingMore(false);
    loadingMoreRef.current = false;
    // Счётчик непрочитанных запоминаем до markChatRead — она его обнуляет,
    // а разделитель «Непрочитанные сообщения» строится по этому числу.
    const unreadAtOpen =
      chatsRef.current.find((chat) => chat.id === activeChatId)?.unread_count ??
      0;
    markChatRead(activeChatId);

    void (async () => {
      try {
        const [history, chatDetails] = await Promise.all([
          api.history(activeChatId, PAGE_SIZE, 0),
          api.chatDetails(activeChatId),
        ]);
        if (cancelled) {
          return;
        }
        const merged = mergeHistory(history, messagesRef.current);
        setMessages((current) => mergeHistory(history, current));
        setHasMore(history.length >= PAGE_SIZE);
        setDetails(chatDetails);
        setPinnedMessage(
          chatDetails.pinned_message
            ? { ...chatDetails.pinned_message, pending: false }
            : null,
        );
        if (unreadAtOpen > 0 && merged.length > 0) {
          const skip = Math.min(unreadAtOpen, merged.length);
          setUnreadDividerMessageId(merged[merged.length - skip].id);
        } else {
          setUnreadDividerMessageId(null);
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
      } finally {
        if (!cancelled) {
          setHistoryLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    session,
    activeChatId,
    api,
    toast,
    markChatRead,
    stopTyping,
    clearTyping,
    chatsRef,
    setDetails,
  ]);

  const reset = useCallback(() => {
    setMessages([]);
    setDetails(null);
    setHasMore(false);
    setHistoryLoading(false);
    setLoadingMore(false);
    setReplyTo(null);
    setEditing(null);
    setPinnedMessage(null);
    setUnreadDividerMessageId(null);
    setScrollToMessageId(null);
    setLightbox(null);
    loadingMoreRef.current = false;
  }, [setDetails]);

  return {
    messages,
    messagesRef,
    setMessages,
    historyLoading,
    hasMore,
    loadingMore,
    replyTo,
    setReplyTo,
    replyToRef,
    editing,
    setEditing,
    pinnedMessage,
    setPinnedMessage,
    pinnedMessageRef,
    unreadDividerMessageId,
    scrollToMessageId,
    setScrollToMessageId,
    lightbox,
    setLightbox,
    handleSend,
    handleUpload,
    handleMediaDownload,
    handleCopyMessage,
    handleReplyMessage,
    handleEditMessage,
    handleCancelReply,
    handleCancelEdit,
    handleEditSubmit,
    handleDeleteMessage,
    handleToggleReaction,
    handleTogglePin,
    handleOpenImage,
    closeLightbox,
    handleLoadMore,
    reset,
  };
}
