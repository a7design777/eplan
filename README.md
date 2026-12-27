# eplan

Планувальник маршрутів для електромобілів по Європі: <https://e.car-ua.com>.
План і структура — у [PLAN.md](PLAN.md), правила роботи — у [CLAUDE.md](CLAUDE.md).

## Деплой

Репозиторій підключено до Cloudflare Workers Builds (Worker `eplan`, гілка `main`):
новий коміт у `main` публікується сам. Яка версія на проді, видно за хешем коміту
в шапці сайту. Вручну: `npm run deploy`.
