# FoundryVTT Patcher

Самостоятельная локальная CLI-утилита для безопасного применения личных изменений в код Foundry Virtual Tabletop. Это не Foundry-модуль: патчер запускается вручную и работает с указанной директорией установки.

Патчер определяет версию Foundry из корневого `package.json`, автоматически выбирает `patches/vX.X.X/manifest.json`, проверяет SHA-256, сохраняет оригинальные файлы в backup и записывает изменения атомарно. Неизвестное состояние любого target-файла блокирует применение всего набора.

Требуется Node.js 20 или новее. Внешних зависимостей нет.

## Команды

```bash
npm run verify -- <foundry-root>
npm run patch -- <foundry-root> [--dry-run]
npm run restore -- <foundry-root>
npm run refresh-manifest -- <foundry-root>
```

- `verify` определяет текущее состояние файлов Foundry без внесения изменений.
- `patch` создает отсутствующие бэкапы и применяет весь набор патчей.
- `restore` восстанавливает оригиналы из проверенных бэкапов.
- `refresh-manifest` пересчитывает хэши после изменения манифеста или replacement-файлов.

Также доступны прямые вызовы `node src/cli.mjs apply|verify|restore|refresh-manifest <foundry-root>` и вычисление отдельного хэша командой `node src/cli.mjs hash <file>`.

## Хэши в `manifest.json`

Каждая операция содержит:

```json
{
	"originalSha256": "хэш чистого файла Foundry",
	"patchedSha256": "хэш результата текущего патча",
	"legacyPatchedSha256": ["хэш результата предыдущей ревизии", "хэш еще более старой ревизии"]
}
```

По этим хэшам определяется состояние каждого файла:

- `originalSha256` — `ORIGINAL`;
- `patchedSha256` — `PATCHED`;
- любой хэш из `legacyPatchedSha256` — `OUTDATED`;
- любой другой хэш — `UNKNOWN`.

`refresh-manifest` берет чистое содержимое из существующего backup. Если backup еще не создан, используется target-файл, но только когда он не похож на известное пропатченное или измененное состояние.

## Операции

`replaceFile` заменяет файл целиком:

```json
{
	"id": "core-license",
	"type": "replaceFile",
	"target": "dist/core/license.mjs",
	"source": "replacements/dist/core/license.mjs",
	"originalSha256": "...",
	"patchedSha256": "...",
	"legacyPatchedSha256": []
}
```

`replaceText` выполняет точечные непересекающиеся замены:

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
	],
	"originalSha256": "...",
	"patchedSha256": "...",
	"legacyPatchedSha256": []
}
```

После редактирования патча выполните:

```bash
npm run refresh-manifest -- <foundry-root>
```

Команда сначала рассчитывает новый результат из чистого оригинала, сохраняет прежний текущий хэш в истории и лишь затем атомарно обновляет manifest.

## Backup и безопасность

- Бэкап файла хранится в `backups/vX.X.X/<target>`.
- Бэкап проверяется по `originalSha256` из манифеста и никогда не перезаписывается.
- Для определения состояния бэкап не нужен.
- Для обновления устаревшего `replaceText` и для `restore` бэкап необходим: один хэш не содержит исходных байтов файла.
- `UNKNOWN`, `MISSING`, ошибка операции или поврежденный бэкап останавливают весь `apply` до записи target-файлов.
- Пути `target` и `source` не могут выйти за пределы соответствующих корневых директорий.

## Разработка

```bash
npm test
```

Патчи для новых версий Foundry добавляются отдельными каталогами `patches/vX.X.X/`; обработчики операций находятся в `src/lib/operations/`.
