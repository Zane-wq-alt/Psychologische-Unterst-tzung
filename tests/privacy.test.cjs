"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Privacy = require("../src/features/privacy.js");

test("privacy panel defaults to local-only mode when no options are supplied", () => {
  const html = Privacy.render();
  assert.match(html, /Облачная синхронизация: выключена/);
  assert.match(html, /Backend не настроен/);
  assert.match(html, /не отправляет дневник, профиль или историю записей на сервер/);
  assert.match(html, /Генеративный ИИ и передача записей ИИ-сервисам: отключены/);
});

test("privacy panel reports storage and cloud states from explicit flags", () => {
  const localBlocked = Privacy.render({
    local: { available: false, blocked: true },
    cloud: { enabled: false, configured: true },
    backups: [{ key: "backup-1" }]
  });
  assert.match(localBlocked, /защищённый режим — запись заблокирована/);
  assert.match(localBlocked, /Облачная синхронизация: выключена/);
  assert.match(localBlocked, /Подключённый облачный backend: настроен/);
  assert.match(localBlocked, /резервные копии в этом браузере: 1/i);

  const cloudEnabled = Privacy.render({
    local: { available: true, blocked: false },
    cloud: { enabled: true, configured: true },
    backups: []
  });
  assert.match(cloudEnabled, /Облачная синхронизация: включена/);
  assert.match(cloudEnabled, /проверьте результат последней операции/);
  assert.match(cloudEnabled, /резервные копии в этом браузере: 0/i);
});

test("privacy panel shows counts but never renders record contents", () => {
  const secret = "PRIVATE-RECORD-CONTENT-DO-NOT-RENDER";
  const html = Privacy.render({
    data: {
      ci: [{ note: secret }, { note: secret }],
      chat: [{ c: secret }],
      notes: [{ text: secret }]
    }
  });
  assert.match(html, /ci: 2/);
  assert.match(html, /chat: 1/);
  assert.match(html, /notes: 1/);
  assert.doesNotMatch(html, new RegExp(secret));
});

test("privacy panel uses safe defaults for malformed optional inputs", () => {
  const html = Privacy.render({
    data: { ci: "not-an-array", chat: null },
    backups: "not-an-array",
    local: null,
    cloud: null
  });
  assert.match(html, /ci: 0/);
  assert.match(html, /chat: 0/);
  assert.match(html, /резервные копии в этом браузере: 0/i);
  assert.match(html, /Локальное хранилище: доступно/);
  assert.match(html, /Облачная синхронизация: выключена/);
});

test("privacy panel clearly warns that JSON export is not separately encrypted", () => {
  const html = Privacy.render();
  assert.match(html, /Экспорт создаёт обычный JSON-файл без отдельного шифрования/);
});
