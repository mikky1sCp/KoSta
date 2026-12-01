// Индикатор набора: кто печатает в открытом чате и когда отправить свой статус.
//
// Живёт отдельно от остального состояния, потому что это единственный домен
// с собственными таймерами и троттлингом, и он ни от чего не зависит, кроме
// WebSocket-клиента.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { WsClient } from '../ws';

/** Через сколько исчезает «печатает…», если обновлений больше не было. */
const TYPING_TIMEOUT_MS = 3_000;
/** Не чаще этого отправляем typing=true при непрерывном наборе. */
const TYPING_THROTTLE_MS = 2_000;
/** Столько тишины в поле ввода — и отправляем typing=false. */
const TYPING_IDLE_MS = 2_000;

export interface TypingState {
  /** Пользователи, которые сейчас печатают в открытом чате. */
  typingUsers: number[];
  /** Пришло событие `typing` от сервера. */
  noteTyping: (userId: number, typing: boolean) => void;
  /** Пользователь что-то ввёл (или стёр) в поле сообщения. */
  handleTypingInput: (hasText: boolean) => void;
  clearTyping: () => void;
  stopTyping: () => void;
  /** Сбрасывает «отправлено» без отправки: связь оборвалась. */
  resetSending: () => void;
  /** Полный сброс при выходе из аккаунта. */
  reset: () => void;
}

export function useTyping(
  wsRef: MutableRefObject<WsClient | null>,
  activeChatIdRef: MutableRefObject<number | null>,
): TypingState {
  const [typingUsers, setTypingUsers] = useState<number[]>([]);

  const timersRef = useRef(new Map<number, number>());
  const stopTimerRef = useRef<number | null>(null);
  const sentRef = useRef(false);
  const chatIdRef = useRef<number | null>(null);
  const lastSentAtRef = useRef(0);

  const clearTyping = useCallback(() => {
    timersRef.current.forEach((timer) => window.clearTimeout(timer));
    timersRef.current.clear();
    setTypingUsers((current) => (current.length === 0 ? current : []));
  }, []);

  const resetSending = useCallback(() => {
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    sentRef.current = false;
    chatIdRef.current = null;
  }, []);

  const stopTyping = useCallback(() => {
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    const chatId = chatIdRef.current;
    chatIdRef.current = null;
    if (!sentRef.current) {
      return;
    }
    sentRef.current = false;
    if (chatId !== null) {
      wsRef.current?.sendTyping(chatId, false);
    }
  }, [wsRef]);

  const noteTyping = useCallback((userId: number, typing: boolean) => {
    setTypingUsers((current) => {
      if (typing) {
        return current.includes(userId) ? current : [...current, userId];
      }
      return current.filter((id) => id !== userId);
    });

    const existing = timersRef.current.get(userId);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      timersRef.current.delete(userId);
    }
    if (typing) {
      const timer = window.setTimeout(() => {
        timersRef.current.delete(userId);
        setTypingUsers((current) => current.filter((id) => id !== userId));
      }, TYPING_TIMEOUT_MS);
      timersRef.current.set(userId, timer);
    }
  }, []);

  const handleTypingInput = useCallback(
    (hasText: boolean) => {
      const chatId = activeChatIdRef.current;
      const client = wsRef.current;
      if (chatId === null || !client?.isConnected()) {
        return;
      }
      if (!hasText) {
        stopTyping();
        return;
      }
      if (stopTimerRef.current !== null) {
        window.clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      const now = Date.now();
      if (
        !sentRef.current ||
        now - lastSentAtRef.current >= TYPING_THROTTLE_MS
      ) {
        if (client.sendTyping(chatId, true)) {
          sentRef.current = true;
          chatIdRef.current = chatId;
          lastSentAtRef.current = now;
        }
      }
      stopTimerRef.current = window.setTimeout(() => {
        stopTimerRef.current = null;
        stopTyping();
      }, TYPING_IDLE_MS);
    },
    [activeChatIdRef, stopTyping, wsRef],
  );

  const reset = useCallback(() => {
    clearTyping();
    resetSending();
  }, [clearTyping, resetSending]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
      if (stopTimerRef.current !== null) {
        window.clearTimeout(stopTimerRef.current);
      }
    };
  }, []);

  return {
    typingUsers,
    noteTyping,
    handleTypingInput,
    clearTyping,
    stopTyping,
    resetSending,
    reset,
  };
}
