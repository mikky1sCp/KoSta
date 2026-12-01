// Домен сессии: вход, выход, истечение токена и профиль текущего пользователя.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { Api } from '../api';
import type { ToastApi } from '../hooks/useToasts';
import type { Me } from '../types';
import {
  clearStoredSession,
  loadStoredSession,
  saveStoredSession,
} from '../utils/session';
import { getErrorMessage } from '../utils/errors';
import type { WsClient } from '../ws';
import type { Session } from './types';

export interface UseSessionOptions {
  api: Api;
  toast: ToastApi;
  wsRef: MutableRefObject<WsClient | null>;
  sessionRef: MutableRefObject<Session | null>;
  /** Сюда кладём обработчик 401: `api` вызывает его из любого запроса. */
  onUnauthorizedRef: MutableRefObject<() => void>;
  /** Сброс остальных доменов состояния при выходе или истечении сессии. */
  onCleared: () => void;
}

export interface SessionState {
  session: Session | null;
  me: Me | null;
  meRef: MutableRefObject<Me | null>;
  authLoading: boolean;
  authError: string;
  handleAuth: (
    phone: string,
    password: string,
    register: boolean,
    remember: boolean,
  ) => Promise<void>;
  handleLogout: () => void;
  handleSessionExpired: () => void;
  setMe: Dispatch<SetStateAction<Me | null>>;
  /** Переключает «Запомнить меня» и приводит localStorage в соответствие. */
  setPersist: (persist: boolean) => void;
}

export function useSession({
  api,
  toast,
  wsRef,
  sessionRef,
  onUnauthorizedRef,
  onCleared,
}: UseSessionOptions): SessionState {
  const [session, setSession] = useState<Session | null>(() => {
    const stored = loadStoredSession();
    return stored ? { ...stored, persist: true } : null;
  });
  const [me, setMe] = useState<Me | null>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');

  const meRef = useRef<Me | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session, sessionRef]);

  useEffect(() => {
    meRef.current = me;
  }, [me]);

  const handleSessionExpired = useCallback(() => {
    if (!sessionRef.current) {
      return;
    }
    sessionRef.current = null;
    clearStoredSession();
    setSession(null);
    setMe(null);
    wsRef.current?.close();
    onCleared();
    toast.error('Сессия истекла. Войдите снова.');
  }, [onCleared, sessionRef, toast, wsRef]);

  useEffect(() => {
    onUnauthorizedRef.current = handleSessionExpired;
  }, [handleSessionExpired, onUnauthorizedRef]);

  const handleAuth = useCallback(
    async (
      phone: string,
      password: string,
      register: boolean,
      remember: boolean,
    ) => {
      setAuthLoading(true);
      setAuthError('');
      try {
        const response = await api.login(phone, password, register);
        if (!response.success || !response.token || response.user_id == null) {
          setAuthError(response.error ?? 'Не удалось выполнить вход');
          return;
        }
        const nextSession: Session = {
          token: response.token,
          userId: response.user_id,
          phone,
          persist: remember,
        };
        if (remember) {
          saveStoredSession({
            token: nextSession.token,
            userId: nextSession.userId,
            phone: nextSession.phone,
          });
        } else {
          clearStoredSession();
        }
        sessionRef.current = nextSession;
        setSession(nextSession);
        setMe({
          user_id: response.user_id,
          phone,
          display_name: null,
          username: null,
          has_avatar: false,
          is_online: true,
        });
        toast.success(
          register ? 'Аккаунт создан. Добро пожаловать!' : 'С возвращением!',
        );
      } catch (error) {
        setAuthError(getErrorMessage(error));
      } finally {
        setAuthLoading(false);
      }
    },
    [api, sessionRef, toast],
  );

  const handleLogout = useCallback(() => {
    const current = sessionRef.current;
    sessionRef.current = null;
    clearStoredSession();
    setSession(null);
    setMe(null);
    wsRef.current?.close();
    onCleared();
    if (current) {
      void api.logout(current.token).catch(() => {
        /* даже если сервер недоступен, локально мы уже вышли */
      });
    }
    toast.success('Вы вышли из аккаунта');
  }, [api, onCleared, sessionRef, toast, wsRef]);

  const setPersist = useCallback(
    (persist: boolean) => {
      setSession((current) => {
        if (!current) {
          return current;
        }
        if (persist) {
          saveStoredSession({
            token: current.token,
            userId: current.userId,
            phone: current.phone,
          });
        } else {
          clearStoredSession();
        }
        return { ...current, persist };
      });
    },
    [],
  );

  return {
    session,
    me,
    meRef,
    authLoading,
    authError,
    handleAuth,
    handleLogout,
    handleSessionExpired,
    setMe,
    setPersist,
  };
}
