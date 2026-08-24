# FoundryVTT Patcher

Самостоятельная локальная CLI-утилита для безопасного применения личных изменений в код Foundry Virtual Tabletop. Это не Foundry-модуль: патчер запускается вручную и работает с указанной директорией установки.

Патчер сверяет SHA-256 каждого исходного файла, сохраняет проверенный backup, использует атомарную замену и никогда не перезаписывает неизвестное содержимое. Повторный запуск безопасен. Зависимостей нет; требуется Node.js 20 или новее.

## Подготовка первого патча

1. Положите изменённый файл в `patches/vX.X.X/replacements/`.
2. Получите SHA-256 оригинального файла:

   ```bash
   node src/cli.mjs hash <путь до исходного файла>
   ```

3. Укажите полученный хеш в `patches/vX.X.X/manifest.json`.

SHA изменённого файла рассчитывается автоматически.

Версия установленного Foundry читается из корневого `package.json`. Патчер автоматически выбирает `patches/patches/vX.X.X//manifest.json`; если версия не определяется или подходящего каталога нет, выполнение безопасно завершается с ошибкой.

## Команды

Проверка текущей директории Foundry без внесения изменений:

```bash
npm run verify -- <foundry-root>
```

Патчинг:

```bash
npm run patch -- <foundry-root>
```

Dry run выполняет все проверки, но не создаёт backup и не меняет файлы:

```bash
npm run patch -- <foundry-root> --dry-run
```

Восстановление из оригинального backup вашей версии Foundry:

```bash
npm run restore -- <foundry-root>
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
	"replacements": [
		{
			"from": "Some hardcoded English string",
			"to": "Русская строка",
			"expectedMatches": 1
		}
	]
}
```

Для операции с файлом конкретной версии Foundry можно указать `originalSha256`. Без него `replaceText` работает по точным текстовым якорям: все `from` или все `to` должны встречаться ровно `expectedMatches` раз. Смешанное или неоднозначное состояние получает статус `UNKNOWN`. SHA исходного файла фиксируется рядом с backup при первом применении.

## Безопасность и backup

- Выбранный manifest обязан содержать точно такую же версию; SHA оригиналов остаются окончательной проверкой совместимости файлов.
- `UNKNOWN`, `MISSING`, ошибка операции или повреждённый backup останавливают весь `apply` до изменения target-файлов.
- Backup создаётся только из файла с ожидаемым оригинальным SHA и никогда не перезаписывается.
- SHA каждого применённого результата сохраняется в `.patched.json`; после изменения manifest такой файл получает состояние `OUTDATED` и может быть безопасно обновлён из первоначального backup.
- Backup хранится в `backups/vX.X.X/<target>` и исключён из Git.
- Пути `target` и `source` не могут выйти за пределы директории Foundry и директории набора патчей соответственно.
- `restore` не перезаписывает target со статусом `UNKNOWN`.

## Разработка

```bash
npm test
```

Новые версии добавляются отдельными каталогами `patches/vX.X.X/`; обработчики операций находятся в `src/lib/operations/`.
