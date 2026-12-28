# План безопасного перехода на ES modules

Актуально для `opora-v2-development` на 2026-12-28.

## Почему нельзя заменить script-теги массово

`index.html` загружает 23 локальных classic scripts в фиксированном порядке. Runtime использует общую область видимости: например, `10-state.js` создаёт `S`, `STORAGE`, `CLOUD`; `20-navigation.js` использует состояние и объявляет `go`, `toast`, `applyUI`; `30-reference-data.js` использует состояние и создаёт справочники; `50-views.js` и `60-weekly.js` добавляют множество функций, которые вызываются из `70-actions.js`. Перевод отдельного файла в module scope скроет его объявления от соседних файлов.

## Инвентаризация

- Уже имеют CommonJS/UMD-границы: `src/core/errors.js`, `src/core/storage.js`, `src/storage/cloud-sync.js`, `src/storage/supabase-transport.js`, `src/storage/e2e-crypto.js`, `src/storage/e2e-transport.js`, `src/storage/merge.js`, `src/storage/supabase-auth.js`, `src/storage/cloud-controller.js`, `src/features/privacy.js`, `src/features/selective-delete.js`.
- Основной UI runtime остаётся classic scripts: `src/legacy/00-assets-and-helpers.js`, `src/legacy/10-state.js`, `src/ui/20-navigation.js`, `src/core/30-reference-data.js`, `src/features/40-predictions.js` … `95-games-and-startup.js`.
- Самый крупный legacy-файл по проверенной инвентаризации — `src/features/60-weekly.js` (около 64 KB); его нельзя переносить одним шагом.

## Порядок работ

1. Сохранить текущий classic-script runtime как рабочую базу; не менять порядок загрузки.
2. Для каждого кандидата выписать экспортируемые символы и импорты; проверить обращения через `window`, inline handlers и динамические `data-a` действия.
3. Начать с независимого leaf-модуля без глобальных потребителей; добавить параллельные unit-тесты и проверку поведения в Chromium.
4. Подключать модуль через отдельный адаптер, который временно публикует только явно перечисленный API в `window`. Не использовать широкую прокладку всех globals.
5. Переносить UI слоями: справочные данные/предсказания → навигация → представления → действия; каждый этап отдельным коммитом.
6. Удалять classic script только после проверки полного набора unit tests, browser smoke tests, offline/PWA precache и отсутствия необъявленных глобальных зависимостей.

## Критерии готовности каждого этапа

- Нет изменения формата или ключей пользовательского хранилища.
- Нет новых сетевых запросов и сторонних зависимостей.
- Все публичные функции и обработчики доступны в прежний момент жизненного цикла.
- `npm test` и `npm run test:browser` проходят.
- Service Worker precache содержит все новые module-файлы.
- Сравнение поведения на чистом тестовом профиле и миграционных фикстурах не выявляет регрессий.

**Запреты:** не запускать миграцию на реальном профиле; не менять `main`; не включать облако и не возвращать генеративный ИИ.
