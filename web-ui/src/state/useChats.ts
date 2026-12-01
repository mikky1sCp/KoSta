// Домен списка чатов: загрузка, счётчики непрочитанного, личное состояние
// (закрепление, мьют, архив), создание/покидание и карточка открытого чата.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { Api } from '../api';
import { ApiError } from '../api';
import type { ToastApi } from '../hooks/useToasts';
import type { ChatDetails, ChatItem } from '../types';
import type { MuteDuration } from '../components/ChatListItem';
import { getErrorMessage } from '../utils/errors';
import { sortChats } from './helpers';
import type { Session } from './types';

/** Пауза перед отправкой отметки о прочтении (пачка сообщений — один запрос). */
const READ_DEBOUNCE_MS = 250;

export interface UseChatsOptions {
  api: Api;
  toast: ToastApi;
  sessionRef: MutableRefObject<Session | null>;
}

export interface ChatsState {
  chats: ChatItem[];
  chatsRef: MutableRefObject<ChatItem[]>;
  chatsLoading: boolean;
  activeChatId: number | null;
  setActiveChatId: Dispatch<SetStateAction<number | null>>;
  activeChatIdRef: MutableRefObject<number | null>;
  /** Строка открытого чата (превью в списке). */
  activeChat: ChatItem | null;
  details: ChatDetails | null;
  setDetails: Dispatch<SetStateAction<ChatDetails | null>>;
  setChats: Dispatch<SetStateAction<ChatItem[]>>;
  /** Заменяет список целиком, сохраняя порядок (закреплённые сверху). */
  replaceChats: (list: ChatItem[]) => void;
  setChatsLoading: Dispatch<SetStateAction<boolean>>;
  /** Сумма непрочитанных для заголовка вкладки. */
  unreadTotal: number;
  refreshChats: (options?: { silent?: boolean }) => Promise<void>;
  markChatRead: (chatId: number) => void;
  scheduleMarkRead: (chatId: number) => void;
  applyChatState: (chat: ChatItem) => void;
  handleToggleChatPin: (chatId: number, pinned: boolean) => void;
  handleToggleChatArchive: (chatId: number, archived: boolean) => void;
  handleMuteChat: (chatId: number, duration: MuteDuration | null) => void;
  handleMarkChatUnread: (chatId: number) => void;
  handleDeleteChat: (chatId: number) => void;
  handleChatCreated: (next: ChatDetails) => void;
  handleDetailsUpdated: (next: ChatDetails) => void;
  handleLeftChat: (chatId: number) => void;
  /** Сброс при выходе из аккаунта. */
  reset: () => void;
}

export function useChats({
  api,
  toast,
  sessionRef,
}: UseChatsOptions): ChatsState {
  const [chats, setChats] = useState<ChatItem[]>([]);
  const [chatsLoading, setChatsLoading] = useState(false);
  const [activeChatId, setActiveChatId] = useState<number | null>(null);
  const [details, setDetails] = useState<ChatDetails | null>(null);

  const chatsRef = useRef<ChatItem[]>([]);
  const activeChatIdRef = useRef<number | null>(null);
  const readTimerRef = useRef<number | null>(null);

  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  const refreshChats = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!sessionRef.current) {
        return;
      }
      if (!options?.silent) {
        setChatsLoading(true);
      }
      try {
        const list = await api.listChats();
        setChats(sortChats(list));
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
      } finally {
        if (!options?.silent) {
          setChatsLoading(false);
        }
      }
    },
    [api, sessionRef, toast],
  );

  const markChatRead = useCallback(
    (chatId: number) => {
      if (!sessionRef.current) {
        return;
      }
      setChats((current) =>
        current.map((chat) =>
          chat.id === chatId &&
          (chat.unread_count !== 0 || chat.marked_unread)
            ? { ...chat, unread_count: 0, marked_unread: false }
            : chat,
        ),
      );
      void api.markRead(chatId).catch(() => {
        /* отметку прочтения можно повторить при следующем сообщении */
      });
    },
    [api, sessionRef],
  );

  const scheduleMarkRead = useCallback(
    (chatId: number) => {
      if (readTimerRef.current !== null) {
        window.clearTimeout(readTimerRef.current);
      }
      readTimerRef.current = window.setTimeout(() => {
        readTimerRef.current = null;
        markChatRead(chatId);
      }, READ_DEBOUNCE_MS);
    },
    [markChatRead],
  );

  const applyChatState = useCallback((chat: ChatItem) => {
    setChats((current) =>
      sortChats(current.map((item) => (item.id === chat.id ? chat : item))),
    );
  }, []);

  const replaceChats = useCallback((list: ChatItem[]) => {
    setChats(sortChats(list));
  }, []);

  const handleToggleChatPin = useCallback(
    (chatId: number, pinned: boolean) => {
      setChats((current) =>
        sortChats(
          current.map((chat) => (chat.id === chatId ? { ...chat, pinned } : chat)),
        ),
      );
      void api
        .updateChatState(chatId, { pinned })
        .then((response) => applyChatState(response.chat))
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
          void refreshChats({ silent: true });
        });
    },
    [api, applyChatState, refreshChats, toast],
  );

  const handleToggleChatArchive = useCallback(
    (chatId: number, archived: boolean) => {
      setChats((current) =>
        current.map((chat) => (chat.id === chatId ? { ...chat, archived } : chat)),
      );
      void api
        .updateChatState(chatId, { archived })
        .then((response) => applyChatState(response.chat))
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
          void refreshChats({ silent: true });
        });
    },
    [api, applyChatState, refreshChats, toast],
  );

  const handleMuteChat = useCallback(
    (chatId: number, duration: MuteDuration | null) => {
      const muted = duration !== null;
      setChats((current) =>
        current.map((chat) => (chat.id === chatId ? { ...chat, muted } : chat)),
      );
      void api
        .updateChatState(chatId, { muted, muteDuration: duration ?? undefined })
        .then((response) => applyChatState(response.chat))
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
          void refreshChats({ silent: true });
        });
    },
    [api, applyChatState, refreshChats, toast],
  );

  const handleMarkChatUnread = useCallback(
    (chatId: number) => {
      setChats((current) =>
        current.map((chat) =>
          chat.id === chatId ? { ...chat, marked_unread: true } : chat,
        ),
      );
      void api
        .updateChatState(chatId, { markedUnread: true })
        .then((response) => applyChatState(response.chat))
        .catch((error) => {
          if (!(error instanceof ApiError && error.status === 401)) {
            toast.error(getErrorMessage(error));
          }
          void refreshChats({ silent: true });
        });
    },
    [api, applyChatState, refreshChats, toast],
  );

  const handleDeleteChat = useCallback(
    (chatId: number) => {
      const chat = chatsRef.current.find((item) => item.id === chatId);
      const isGroup = chat?.is_group ?? false;
      const question = isGroup
        ? 'Покинуть группу?'
        : 'Удалить чат из списка? История у собеседника останется.';
      if (!window.confirm(question)) {
        return;
      }
      setChats((current) => current.filter((item) => item.id !== chatId));
      setActiveChatId((current) => (current === chatId ? null : current));
      void api.deleteChat(chatId).catch((error) => {
        if (!(error instanceof ApiError && error.status === 401)) {
          toast.error(getErrorMessage(error));
        }
        void refreshChats({ silent: true });
      });
    },
    [api, refreshChats, toast],
  );

  const handleChatCreated = useCallback(
    (next: ChatDetails) => {
      setDetails(next);
      setActiveChatId(next.chat.id);
      setChats((current) => {
        const withoutChat = current.filter((chat) => chat.id !== next.chat.id);
        return sortChats([next.chat, ...withoutChat]);
      });
      void refreshChats({ silent: true });
      toast.success(next.chat.is_group ? 'Группа создана' : 'Чат создан');
    },
    [refreshChats, toast],
  );

  const handleDetailsUpdated = useCallback((next: ChatDetails) => {
    setDetails(next);
    setChats((current) =>
      current.map((chat) =>
        chat.id === next.chat.id
          ? { ...chat, title: next.chat.title, is_group: next.chat.is_group }
          : chat,
      ),
    );
  }, []);

  const handleLeftChat = useCallback(
    (chatId: number) => {
      setChats((current) => current.filter((chat) => chat.id !== chatId));
      setActiveChatId((current) => (current === chatId ? null : current));
      void refreshChats({ silent: true });
    },
    [refreshChats],
  );

  const reset = useCallback(() => {
    setChats([]);
    setActiveChatId(null);
    setDetails(null);
    setChatsLoading(false);
    if (readTimerRef.current !== null) {
      window.clearTimeout(readTimerRef.current);
      readTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (readTimerRef.current !== null) {
        window.clearTimeout(readTimerRef.current);
      }
    };
  }, []);

  const activeChat = useMemo(
    () => chats.find((chat) => chat.id === activeChatId) ?? null,
    [chats, activeChatId],
  );

  const unreadTotal = useMemo(
    () =>
      chats.reduce(
        (sum, chat) =>
          sum +
          (chat.unread_count > 0
            ? chat.unread_count
            : chat.marked_unread
              ? 1
              : 0),
        0,
      ),
    [chats],
  );

  return {
    chats,
    chatsRef,
    chatsLoading,
    activeChatId,
    setActiveChatId,
    activeChatIdRef,
    activeChat,
    details,
    setDetails,
    setChats,
    replaceChats,
    setChatsLoading,
    unreadTotal,
    refreshChats,
    markChatRead,
    scheduleMarkRead,
    applyChatState,
    handleToggleChatPin,
    handleToggleChatArchive,
    handleMuteChat,
    handleMarkChatUnread,
    handleDeleteChat,
    handleChatCreated,
    handleDetailsUpdated,
    handleLeftChat,
    reset,
  };
}
