// Композиция доменов: здесь собираются сессия, чаты, лента, набор и WebSocket,
// а также состояние оболочки (модалки, палитра, шорткаты).
//
// Компонент `App` после этого только раскладывает готовые пропсы по разметке.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createApi, type Api } from '../api';
import { useDrafts } from '../hooks/useDrafts';
import { useNotifications } from '../hooks/useNotifications';
import { useTheme } from '../hooks/useTheme';
import { useToasts } from '../hooks/useToasts';
import type { Me, UserSearchItem } from '../types';
import { getErrorMessage } from '../utils/errors';
import { buildTypingLabel } from '../utils/format';
import { messagePreview } from '../utils/media';
import type { WsClient } from '../ws';
import { useChats } from './useChats';
import { useMessages } from './useMessages';
import { useRealtime } from './useRealtime';
import { useSession } from './useSession';
import { useTyping } from './useTyping';
import type { ModalKind, Session } from './types';

export function useMessenger() {
  const [theme, setTheme, toggleTheme] = useTheme();
  const { toasts, remove, toast } = useToasts();
  const drafts = useDrafts();
  const notifications = useNotifications();

  // Общие refs: создаются до хуков, потому что нужны им всем.
  const sessionRef = useRef<Session | null>(null);
  const wsRef = useRef<WsClient | null>(null);
  const onUnauthorizedRef = useRef<() => void>(() => {});
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [modal, setModal] = useState<ModalKind | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const api = useMemo<Api>(
    () =>
      createApi({
        getToken: () => sessionRef.current?.token ?? null,
        onUnauthorized: () => onUnauthorizedRef.current(),
      }),
    [],
  );

  // Порядок важен: домены зависят только от созданных выше.
  const session = useSession({
    api,
    toast,
    wsRef,
    sessionRef,
    onUnauthorizedRef,
    // Вызывается при выходе/истечении: закрываем модалки и чистим домены.
    onCleared: () => {
      setModal(null);
      setPaletteOpen(false);
      chats.reset();
      typing.reset();
      messages.reset();
    },
  });

  const chats = useChats({ api, toast, sessionRef });
  const typing = useTyping(wsRef, chats.activeChatIdRef);
  const messages = useMessages({
    api,
    toast,
    session: session.session,
    wsRef,
    activeChatId: chats.activeChatId,
    activeChatIdRef: chats.activeChatIdRef,
    chatsRef: chats.chatsRef,
    meRef: session.meRef,
    setChats: chats.setChats,
    setDetails: chats.setDetails,
    markChatRead: chats.markChatRead,
    refreshChats: chats.refreshChats,
    stopTyping: typing.stopTyping,
    clearTyping: typing.clearTyping,
  });

  const { wsStatus } = useRealtime({
    session: session.session,
    wsRef,
    meRef: session.meRef,
    chatsRef: chats.chatsRef,
    activeChatId: chats.activeChatId,
    activeChatIdRef: chats.activeChatIdRef,
    onUnauthorizedRef,
    setMessages: messages.setMessages,
    setChats: chats.setChats,
    setDetails: chats.setDetails,
    setActiveChatId: chats.setActiveChatId,
    setReplyTo: messages.setReplyTo,
    setEditing: messages.setEditing,
    setPinnedMessage: messages.setPinnedMessage,
    applyChatState: chats.applyChatState,
    scheduleMarkRead: chats.scheduleMarkRead,
    refreshChats: chats.refreshChats,
    noteTyping: typing.noteTyping,
    resetTypingSending: typing.resetSending,
    notifications,
    toast,
  });

  // ---------- загрузка профиля и чатов после входа ----------

  const { setMe } = session;
  const { replaceChats, setChatsLoading } = chats;
  useEffect(() => {
    if (!session.session) {
      return;
    }
    let cancelled = false;
    setChatsLoading(true);
    void (async () => {
      try {
        const [meData, chatList] = await Promise.all([api.me(), api.listChats()]);
        if (cancelled) {
          return;
        }
        setMe(meData);
        replaceChats(chatList);
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
      } finally {
        if (!cancelled) {
          setChatsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.session, api, toast, setMe, replaceChats, setChatsLoading]);

  // ---------- заголовок вкладки ----------

  useEffect(() => {
    document.title = chats.unreadTotal > 0 ? `(${chats.unreadTotal}) KoSta` : 'KoSta';
  }, [chats.unreadTotal]);

  // ---------- глобальные шорткаты ----------

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (modal !== null || messages.lightbox !== null || paletteOpen) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const isTyping =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      const key = event.key.toLowerCase();

      // Ctrl/Cmd+K — палитра глобального поиска (как в Telegram/Notion).
      if ((event.ctrlKey || event.metaKey) && key === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      // «/» вне поля ввода — фокус на поиск чатов в сайдбаре.
      if (key === '/' && !isTyping && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [modal, messages.lightbox, paletteOpen]);

  // ---------- навигация ----------

  const { setActiveChatId } = chats;
  const { setScrollToMessageId } = messages;
  const { handleChatCreated, handleLeftChat } = chats;

  const selectChat = useCallback(
    (chatId: number) => {
      setScrollToMessageId(null);
      setActiveChatId(chatId);
    },
    [setActiveChatId, setScrollToMessageId],
  );

  const backToChats = useCallback(() => {
    setScrollToMessageId(null);
    setActiveChatId(null);
  }, [setActiveChatId, setScrollToMessageId]);

  /** Переход к чату из палитры поиска. */
  const openChat = useCallback(
    (chatId: number) => {
      setPaletteOpen(false);
      setScrollToMessageId(null);
      setActiveChatId(chatId);
    },
    [setActiveChatId, setScrollToMessageId],
  );

  /** Переход к конкретному сообщению из глобального поиска. */
  const openMessage = useCallback(
    (chatId: number, messageId: number) => {
      setPaletteOpen(false);
      setActiveChatId(chatId);
      setScrollToMessageId(messageId);
    },
    [setActiveChatId, setScrollToMessageId],
  );

  /** Начать личный чат с человеком, найденным через поиск людей. */
  const startChat = useCallback(
    async (user: UserSearchItem) => {
      setPaletteOpen(false);
      if (!user.username) {
        toast.error('У пользователя нет username');
        return;
      }
      try {
        const next = await api.createPrivate('', user.username);
        handleChatCreated(next);
      } catch (error) {
        toast.error(getErrorMessage(error));
      }
    },
    [api, handleChatCreated, toast],
  );

  const scrollToMessageDone = useCallback(() => {
    setScrollToMessageId(null);
  }, [setScrollToMessageId]);

  // Модалки закрываем вместе с их действиями — так же, как раньше в App.
  const onChatCreated = useCallback(
    (next: Parameters<typeof handleChatCreated>[0]) => {
      setModal(null);
      handleChatCreated(next);
    },
    [handleChatCreated],
  );

  const onLeftChat = useCallback(
    (chatId: number) => {
      setModal(null);
      handleLeftChat(chatId);
    },
    [handleLeftChat],
  );

  const openChatInfo = useCallback(() => {
    if (chats.activeChatId !== null) {
      setModal('info');
    }
  }, [chats.activeChatId]);

  /** Профиль обновился: имя влияет на заголовки личных чатов. */
  const handleProfileChange = useCallback(
    (next: Me) => {
      session.setMe(next);
      void chats.refreshChats({ silent: true });
    },
    [chats.refreshChats, session.setMe],
  );

  // ---------- представления для разметки ----------

  const typingLabel = useMemo(
    () =>
      buildTypingLabel(
        typing.typingUsers,
        chats.details?.participants ?? [],
        chats.activeChat?.is_group === true,
      ),
    [typing.typingUsers, chats.details, chats.activeChat],
  );

  // Представление ответа для композера: автор + короткий текст цитаты.
  const replyToView = useMemo(() => {
    if (!messages.replyTo) {
      return null;
    }
    const author = messages.replyTo.is_outgoing
      ? 'Вы'
      : chats.details?.participants.find(
          (participant) => participant.user_id === messages.replyTo?.sender_id,
        )?.phone ?? 'Участник';
    return { author, text: messagePreview(messages.replyTo) };
  }, [messages.replyTo, chats.details]);

  const editingView = useMemo(
    () => (messages.editing ? { text: messages.editing.text } : null),
    [messages.editing],
  );

  return {
    // инфраструктура
    api,
    toast,
    // оболочка
    theme,
    setTheme,
    toggleTheme,
    toasts,
    removeToast: remove,
    drafts,
    notifications,
    wsStatus,
    modal,
    setModal,
    paletteOpen,
    setPaletteOpen,
    searchInputRef,
    // сессия
    session: session.session,
    me: session.me,
    setMe: session.setMe,
    authLoading: session.authLoading,
    authError: session.authError,
    handleAuth: session.handleAuth,
    handleLogout: session.handleLogout,
    setPersist: session.setPersist,
    handleProfileChange,
    // чаты
    chats: chats.chats,
    chatsLoading: chats.chatsLoading,
    activeChat: chats.activeChat,
    activeChatId: chats.activeChatId,
    details: chats.details,
    refreshChats: chats.refreshChats,
    markChatRead: chats.markChatRead,
    handleToggleChatPin: chats.handleToggleChatPin,
    handleToggleChatArchive: chats.handleToggleChatArchive,
    muteChat: chats.handleMuteChat,
    markChatUnread: chats.handleMarkChatUnread,
    deleteChat: chats.handleDeleteChat,
    onDetailsUpdated: chats.handleDetailsUpdated,
    // лента
    messages: messages.messages,
    historyLoading: messages.historyLoading,
    hasMore: messages.hasMore,
    loadingMore: messages.loadingMore,
    unreadDividerMessageId: messages.unreadDividerMessageId,
    scrollToMessageId: messages.scrollToMessageId,
    replyToView,
    editingView,
    pinnedMessage: messages.pinnedMessage,
    lightbox: messages.lightbox,
    handleSend: messages.handleSend,
    handleUpload: messages.handleUpload,
    handleLoadMore: messages.handleLoadMore,
    handleMediaDownload: messages.handleMediaDownload,
    handleCopyMessage: messages.handleCopyMessage,
    handleReplyMessage: messages.handleReplyMessage,
    handleEditMessage: messages.handleEditMessage,
    handleCancelReply: messages.handleCancelReply,
    handleCancelEdit: messages.handleCancelEdit,
    handleEditSubmit: messages.handleEditSubmit,
    handleDeleteMessage: messages.handleDeleteMessage,
    handleToggleReaction: messages.handleToggleReaction,
    handleTogglePin: messages.handleTogglePin,
    handleOpenImage: messages.handleOpenImage,
    closeLightbox: messages.closeLightbox,
    // набор и навигация
    typingLabel,
    handleTypingInput: typing.handleTypingInput,
    selectChat,
    backToChats,
    openChat,
    openMessage,
    startChat,
    scrollToMessageDone,
    onChatCreated,
    onLeftChat,
    openChatInfo,
  };
}
