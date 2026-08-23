# Foundry VTT Patcher

Самостоятельная локальная CLI-утилита для безопасного применения личных изменений к Foundry Virtual Tabletop. Это не Foundry-модуль: патчер запускается вручную и работает с указанной директорией установки.

```text
clean Foundry v14.367.0
        +
patches/v14.367.0
        ↓
customized Foundry
```

Патчер сверяет SHA-256 каждого исходного файла, сохраняет проверенный backup, использует атомарную замену и никогда не перезаписывает неизвестное содержимое. Повторный запуск безопасен. Зависимостей нет; требуется Node.js 20 или новее.

## Подготовка первого патча

1. Положите изменённый файл в `patches/v14.367.0/replacements/dist/core/license.mjs`.
2. Получите SHA-256 оригинального файла:

   ```bash
   node src/cli.mjs hash "C:\FoundryVTT\dist\core\license.mjs"
   ```

3. Укажите полученный хеш в `patches/v14.367.0/manifest.json`.

SHA изменённого файла рассчитывается автоматически.

Версия установленного Foundry читается из корневого `package.json`. Патчер автоматически выбирает `patches/v<version>/manifest.json`; если версия не определяется или подходящего каталога нет, выполнение безопасно завершается с ошибкой.

## Команды

Установка внешних пакетов не нужна. При желании `npm install` лишь создаст lock-файл.

Проверка без изменений:

```bash
npm run verify -- "C:\FoundryVTT"
```

Применение:

```bash
npm run patch -- "C:\FoundryVTT"
```

Dry run выполняет все проверки, но не создаёт backup и не меняет Foundry:

```bash
npm run patch -- "C:\FoundryVTT" --dry-run
```

Восстановление из проверенного backup:

```bash
npm run restore -- "C:\FoundryVTT"
```

Также доступны прямые вызовы `node src/cli.mjs apply|verify|restore <foundry-root>`.

## Manifest

`replaceFile` хранит путь к replacement и SHA оригинала:

```json
{
  "id": "core-license",
  "type": "replaceFile",
  "target": "dist/core/license.mjs",
  "source": "replacements/dist/core/license.mjs",
  "originalSha256": "..."
}
```

`replaceText` выполняет все проверки до записи и применяет непересекающиеся замены одним атомарным изменением файла:

```json
{
  "id": "join-localization",
  "type": "replaceText",
  "target": "dist/server/views/join.mjs",
  "originalSha256": "...",
  "replacements": [
    {
      "from": "Some hardcoded English string",
      "to": "Русская строка",
      "expectedMatches": 1
    }
  ]
}
```

Состояние `PATCHED` для `replaceText` подтверждается точным обратным преобразованием и сравнением SHA-256 с оригиналом. Простого наличия строки `to` недостаточно.

## Безопасность и backup

- Проверяются `dist/`, `dist/core/`, `dist/server/` и версия в корневом `package.json`.
- Выбранный manifest обязан содержать точно такую же версию; SHA оригиналов остаются окончательной проверкой совместимости файлов.
- `UNKNOWN`, `MISSING`, ошибка операции или повреждённый backup останавливают весь `apply` до изменения target-файлов.
- Backup создаётся только из файла с ожидаемым оригинальным SHA и никогда не перезаписывается.
- Backup хранится в `backups/v<detected-version>/<target>` и исключён из Git.
- Пути `target` и `source` не могут выйти за пределы Foundry root и patch set соответственно.
- `restore` не перезаписывает target со статусом `UNKNOWN`.

## Разработка

```bash
npm test
```

Новые версии добавляются отдельными каталогами `patches/v14.xxx/`; обработчики операций находятся в `src/lib/operations/`.
