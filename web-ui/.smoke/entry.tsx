// Точка входа для smoke-проверки рендера вне браузера.
// Не входит в сборку: tsconfig включает только `src`.
import { renderToString } from 'react-dom/server';
import { App } from '../src/App';

export function render(): string {
  return renderToString(<App />);
}
