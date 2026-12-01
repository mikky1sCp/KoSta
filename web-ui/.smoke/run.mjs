// Smoke-проверка рендера без браузера.
//
// Собираем <App /> в один CommonJS-бандл через Vite (configFile: false — чтобы
// не запускать внешние процессы, которых нет в песочнице) и рендерим его через
// react-dom/server. Это ловит то, что не видит проверка типов: порядок хуков,
// TDZ в замыканиях и неверные импорты между модулями состояния.
import { createRequire } from 'node:module';
import { build } from 'vite';

const require = createRequire(import.meta.url);

const store = new Map();
const localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

globalThis.localStorage = localStorage;
globalThis.window = {
  localStorage,
  location: { protocol: 'http:', host: '127.0.0.1:8081' },
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  documentElement: { classList: { toggle() {} }, style: {} },
  addEventListener() {},
  removeEventListener() {},
  visibilityState: 'visible',
  title: '',
};

await build({
  configFile: false,
  logLevel: 'error',
  build: {
    ssr: '.smoke/entry.tsx',
    outDir: '.smoke/out',
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      output: { format: 'cjs', entryFileNames: 'entry.cjs' },
    },
  },
});

const { render } = require('./out/entry.cjs');

function check(html, expected, label) {
  const missing = expected.filter((text) => !html.includes(text));
  if (missing.length > 0) {
    console.error(`FAIL (${label}): в разметке нет:`, missing.join(', '));
    process.exitCode = 1;
    return false;
  }
  console.log(`OK (${label}): отрендерено ${html.length} символов`);
  return true;
}

// 1. Экран входа: сессии нет.
check(render(), ['KoSta', 'Телефон', 'Пароль', 'Войти'], 'вход');

// 2. Основная оболочка: сессия восстановлена из localStorage.
//    Эффекты в SSR не выполняются, но все хуки и вся разметка проходят
//    с непустой сессией — это и есть проверка связывания доменов.
store.set(
  'kosta.session.v1',
  JSON.stringify({
    token: 'smoke-token',
    userId: 1,
    phone: '+79990000001',
    savedAt: Date.now(),
  }),
);
check(
  render(),
  ['KoSta', 'Поиск по чатам', 'Выберите чат слева'],
  'оболочка',
);

