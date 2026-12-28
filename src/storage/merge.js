/* Трёхстороннее слияние данных «Опоры» на устройстве (после расшифровки облачной копии).
   Сравниваются три состояния: база (то, что было при последней успешной синхронизации),
   локальные данные и облачная копия. Модель данных не меняется:
   - события определяются по постоянному id, чек-ины и эпизоды — по существующей метке t;
     остальные коллекции — по содержимому; одинаковые повторы различаются порядковым номером;
   - изменение записи с устойчивым ключом остаётся обновлением той же записи; в коллекциях
     без такого ключа правка представляется удалением старой и добавлением новой версии;
   - остальные поля сравниваются по листьям вложенных объектов (профиль, настройки, отметки по датам и т. д.).
   Правила для листьев: если одна сторона не менялась относительно базы, берётся другая;
   если изменены обе — выигрывает локальная версия, но «правка против удаления» сохраняет правку.
   Ничего не удаляется только потому, что записи нет на одной из сторон: нужна база, где она была. */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.OporaMerge = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var KEYED = ["ci", "ep", "ev", "chat", "notes", "cc", "cp"];
  var SKIP_TOP = ["schemaVersion", "cloudRevision", "cloudConsent", "cloudBase"];

  function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

  function stable(value) {
    if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
    if (isObject(value)) {
      return "{" + Object.keys(value).sort().map(function (key) {
        return JSON.stringify(key) + ":" + stable(value[key]);
      }).join(",") + "}";
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  // Быстрый несекретный хеш (cyrb53) только для обнаружения изменений на устройстве.
  function hash(text) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }

  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function pathKey(parts) { return JSON.stringify(parts); }

  // Для событий используется постоянный id, для чек-инов и эпизодов — их
  // существующая временная метка t. Это позволяет распознавать правки записи.
  function recordToken(collection, item, seen) {
    var hasEventId = collection === "ev" && isObject(item) &&
      ((typeof item.id === "string" && item.id.length > 0) ||
       (typeof item.id === "number" && Number.isFinite(item.id)));
    var hasTimestamp = (collection === "ci" || collection === "ep") && isObject(item) &&
      typeof item.t === "number" && Number.isFinite(item.t);
    var identity = hasEventId ? "id:" + String(item.id) :
      hasTimestamp ? "time:" + String(item.t) :
      "hash:" + hash(stable(item));
    var n = seen[identity] || 0;
    seen[identity] = n + 1;
    return identity + "#" + n;
  }

  // Разворачивает состояние в плоскую таблицу листьев: ключ пути -> { path, value, hash, keyed }.
  function flatten(state) {
    var leaves = Object.create(null);
    function put(path, value, keyed) {
      leaves[pathKey(path)] = { path: path, value: value, hash: hash(stable(value)), keyed: keyed };
    }
    function walk(value, path) {
      if (isObject(value)) {
        Object.keys(value).forEach(function (key) { walk(value[key], path.concat([key])); });
      } else {
        put(path, value, false);
      }
    }
    Object.keys(state || {}).forEach(function (key) {
      if (SKIP_TOP.indexOf(key) !== -1) return;
      var value = state[key];
      if (KEYED.indexOf(key) !== -1 && Array.isArray(value)) {
        var seen = Object.create(null);
        var legacySeen = Object.create(null);
        value.forEach(function (item) {
          var token = recordToken(key, item, seen);
          put([key, token], item, true);
          // Совместимость со старыми cloudBase, где все коллекции
          // индексировались по хешу содержимого записи.
          var legacyHash = hash(stable(item));
          var legacyN = legacySeen[legacyHash] || 0;
          legacySeen[legacyHash] = legacyN + 1;
          leaves[pathKey([key, token])].legacyPath =
            pathKey([key, "hash:" + legacyHash + "#" + legacyN]);
        });
      } else {
        walk(value, [key]);
      }
    });
    return leaves;
  }

  // Отпечаток для хранения как «база последней синхронизации»: путь -> хеш.
  function fingerprint(state) {
    var leaves = flatten(state), out = {};
    Object.keys(leaves).forEach(function (key) { out[key] = leaves[key].hash; });
    return out;
  }

  function setNested(target, path, value) {
    var node = target;
    for (var i = 0; i < path.length - 1; i += 1) {
      if (!isObject(node[path[i]])) node[path[i]] = {};
      node = node[path[i]];
    }
    node[path[path.length - 1]] = value;
  }

  function deleteNested(target, path) {
    var node = target;
    for (var i = 0; i < path.length - 1; i += 1) {
      if (!isObject(node[path[i]])) return;
      node = node[path[i]];
    }
    delete node[path[path.length - 1]];
  }

  // base: отпечаток (или null), local/remote: состояния, defaults: пустое состояние (fresh()).
  // Для листьев, которых нет в базе, «неизменённым» считается значение по умолчанию:
  // новое пустое устройство принимает облачные значения, а не затирает их своими.
  function merge(options) {
    options = options || {};
    var local = options.local, remote = options.remote;
    if (!isObject(local) || !isObject(remote)) return { ok: false, error: "invalid-state" };
    var base = isObject(options.base) ? options.base : {};
    var defaults = flatten(options.defaults || {});

    var L = flatten(local), R = flatten(remote);
    var keys = Object.create(null);
    Object.keys(L).forEach(function (k) { keys[k] = 1; });
    Object.keys(R).forEach(function (k) { keys[k] = 1; });

    var merged = clone(local);
    var stats = { added: 0, removed: 0, updated: 0, conflicts: [] };
    var keyedRemoved = Object.create(null);
    var keyedAdded = Object.create(null);
    var keyedUpdated = Object.create(null);

    Object.keys(keys).forEach(function (k) {
      var l = L[k], r = R[k];
      var hl = l ? l.hash : undefined, hr = r ? r.hash : undefined;
      var item = l || r;
      var hb = base[k] !== undefined ? base[k] : (!item.keyed && defaults[k] ? defaults[k].hash : undefined);
      // Если база создана до перехода событий на стабильный id, используем
      // старый хеш-путь только когда одна из сторон всё ещё совпадает с базой.
      if (hb === undefined && item.keyed) {
        if (l && l.legacyPath && base[l.legacyPath] === l.hash) hb = l.hash;
        else if (r && r.legacyPath && base[r.legacyPath] === r.hash) hb = r.hash;
      }
      if (hl === hr) return;

      var takeRemote;
      if (hr === hb) takeRemote = false;
      else if (hl === hb) takeRemote = true;
      else if (hl === undefined) { takeRemote = true; stats.conflicts.push({ path: item.path, kind: "edit-vs-delete" }); }
      else if (hr === undefined) { takeRemote = false; stats.conflicts.push({ path: item.path, kind: "edit-vs-delete" }); }
      else { takeRemote = false; stats.conflicts.push({ path: item.path, kind: "both-edited" }); }
      if (!takeRemote) return;

      if (item.keyed) {
        var coll = item.path[0];
        if (r && l) (keyedUpdated[coll] = keyedUpdated[coll] || Object.create(null))[item.path[1]] = r.value;
        else if (r) (keyedAdded[coll] = keyedAdded[coll] || []).push(r.value);
        else (keyedRemoved[coll] = keyedRemoved[coll] || Object.create(null))[item.path[1]] = true;
        if (r && l) stats.updated += 1; else if (r) stats.added += 1; else stats.removed += 1;
      } else {
        if (r) setNested(merged, item.path, clone(r.value)); else deleteNested(merged, item.path);
        stats.updated += 1;
      }
    });

    // Коллекции: сохраняем локальный порядок, затем дописываем новые облачные записи в их порядке.
    KEYED.forEach(function (coll) {
      if (!keyedRemoved[coll] && !keyedAdded[coll] && !keyedUpdated[coll]) return;
      var seen = Object.create(null);
      var kept = [];
      (Array.isArray(local[coll]) ? local[coll] : []).forEach(function (item) {
        var token = recordToken(coll, item, seen);
        if (keyedRemoved[coll] && keyedRemoved[coll][token]) return;
        if (keyedUpdated[coll] && Object.prototype.hasOwnProperty.call(keyedUpdated[coll], token)) {
          kept.push(clone(keyedUpdated[coll][token]));
        } else kept.push(item);
      });
      merged[coll] = kept.concat(clone(keyedAdded[coll] || []));
    });

    return {
      ok: true,
      state: merged,
      stats: stats,
      changedLocal: stable(merged) !== stable(local),
      changedRemote: stable(stripCloud(merged)) !== stable(stripCloud(remote))
    };
  }

  function stripCloud(state) {
    var copy = clone(state);
    SKIP_TOP.forEach(function (key) { if (key !== "schemaVersion") delete copy[key]; });
    return copy;
  }

  return { fingerprint: fingerprint, merge: merge, KEYED: KEYED };
});
