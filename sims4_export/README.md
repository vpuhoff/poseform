# Poseform → Sims 4

Скрипты, которые превращают позу из студии поз [Poseform](https://github.com/vpuhoff/poseform) в клип Sims 4 и `.package`. Главный путь — без Blender: JSON Poseform → клип → пакет, который заменяет CAS-анимацию черты.

Это инструменты для автора мода, а не мод: в `Mods` кладётся только итоговый `.package`.

Версия **1.0.0**. Релиз `releases/1.0.0/`:
- `Poseform_book_CAS_Romantic_m.package` — пример мода: поза «с книгой» вместо CAS-анимации черты «Романтик» у мужчин. Положить в `Mods`, зависимостей нет. Не ставить вместе с другими модами, заменяющими эту анимацию (например, Mortimer_book_CAS_Romantic_m).
- `Poseform_Sims4_tools_1.0.0.zip` — скрипты (`src/sims4_export`) и этот README. Нужен Python 3.8+; для команд `blend` — Blender 2.93+, для `package` — `s4tk-build`.

## Поза на черту в CAS (основной путь)

```bash
python3 src/sims4_export/tools/poseform_to_sims4.py trait pose.json --out build/Romantic_pose.package
```

- Когда в редакторе персонажа выбирают черту, Сим проигрывает её анимацию. Пакет **заменяет клип EA** этой анимации: тот же ключ (`CLIP` и `CLIP_HEADER`, группа 0, instance = FNV-1 64 от имени клипа), значит в CAS вместо анимации Сим встаёт в позу.
- Встроенный шаблон — «Романтик», мужчины: `a_CAS_trait_romantic_m_cockHeadAndSway_x` (instance `0xDF8B7CE7E352F410`, 10 с, 137 каналов). Для другой черты или пола передайте свой шаблон: `--template клип.clip` (клип версии 14 с одним кадром на канал, например выгруженный Sims 4 Studio).
- Поза отражается: CAS показывает клип зеркально (книга в правой руке на экране — кости `b__L_*` в клипе). Для клипов не из CAS — `--no-mirror`.
- Работает только для мужчин с этой чертой и только в CAS. Конфликтует с любым модом, который заменяет тот же клип.
- `inspect` показывает, что внутри пакета или клипа: `poseform_to_sims4.py inspect файл.package`.

Клип пишется на чистом Python 3 (`tools/s4clip.py`): локальные преобразования костей из позы, затем каналы (поворот 4×12 бит, сдвиг 3×10 бит), преамбула и состав каналов — из шаблона. Отдельно: `clip` пишет `.clip` и `.clipheader` в папку, `--name` переименовывает клип.

## Через Blender и S4AT

1. **Poseform**: поза с фото или вручную, затем `get_state` с `path` (или `export` в `json`). В файле — повороты всех 165 костей рига Sims 4.
2. **Blender**: `poseform_s4.py` ставит позу на риг Sims 4 (S4AT или `.dae`) и записывает её в Action: по одному на позу, ключи на кадрах 0 и 1.
3. **Sims 4 Animation Tools**: экспорт Action в `.clip`, как для любой своей анимации.
4. **`.package`**: `poseform_to_sims4.py package` кладёт клипы в пакет с ключом, по которому их ищет игра: тип `CLIP` `0x6B20C4F3`, группа 0, instance — FNV-1 64 от имени клипа в нижнем регистре.

Оси рига определяются сами по положению костей в покое: подходит риг с Y вверх (импорт `.dae`) и с Z вверх (обычный `.blend`). Кости ищутся по именам `b__Имя__`. Брови и рот Poseform сдвигает, а не только поворачивает — такие кости получают и перемещение.

## Использование

Аддон Blender: Edit → Preferences → Add-ons → Install… → `src/sims4_export/blender/poseform_s4.py`. Затем выделите арматуру рига и выберите File → Import → Poseform pose (.json); можно выбрать несколько файлов.

Без интерфейса (из `/workspace`):

```bash
# Позы → .blend с Action на риге (имя Action = будущее имя клипа)
python3 src/sims4_export/tools/poseform_to_sims4.py blend --rig rig.blend \
    --out build/poses.blend --name a_reading references/pose_book4/pose_book4.json

# Клипы, экспортированные S4AT → .package
python3 src/sims4_export/tools/poseform_to_sims4.py package --out build/poses.package build/clips/*.clip

# Хеши имени клипа
python3 src/sims4_export/tools/poseform_to_sims4.py hash a_reading
```

Рядом с `.blend` пишется отчёт: сколько костей поставлено и насколько суставы разошлись с JSON.

## Совместимость и ограничения

- Blender 2.93+ (проверено в 3.4.1), взрослый риг Sims 4 мужской или женский: у них общий скелет.
- Прямая запись клипа (`trait`, `clip`) поддерживает только клипы с одним кадром на канал — для поз этого достаточно.
- Кости формы лица `CAS_*` и слоты в клипе остаются в покое рига игры: Poseform подгоняет их под свою модель, в игре их задают ползунки CAS.
- Для Pose Player нужна ещё его tuning-обвязка (список поз) — её формат не реализован.
- Имя клипа: латиница, цифры и `_`.

## Проверка

```bash
python3 -m unittest discover -s src/sims4_export/tests -p 'test_*.py'
blender -b --factory-startup --python src/sims4_export/tests/blender_roundtrip.py -- \
    tools/poseform/models/MortimerGoth/MortimerGoth.dae build/s4test references/pose_book4/pose_book4.json
```

`test_clip.py` сверяет с клипом релиза 1.4.37 (проверен в игре): заголовок совпадает побайтно, каналы из позы — до 0,05° и 0,01 мм, суставы, собранные обратно из готового пакета, — с позой Poseform до 0,05 см.

Тест в Blender ставит позу на настоящий риг Sims 4 в двух ориентациях (Y и Z вверх), сверяет суставы с JSON (порог 0,5 см) и рендерит превью в `build/s4test`. Нужны Blender и Mesa: `sudo apt-get install blender libegl1 libgl1-mesa-dri`.

## Структура

```
src/sims4_export/
  tools/poseform_to_sims4.py     команды trait / clip / inspect / blend / package / hash
  tools/s4clip.py                чтение и запись клипа Sims 4 (CLIP v14)
  tools/dbpf.py                  чтение и запись .package (DBPF 2.1, zlib)
  data/rig_rest_adult.json       покой взрослого рига Sims 4
  data/templates/*.clip          шаблоны клипов черт
  blender/poseform_s4.py         аддон и CLI для Blender: JSON Poseform → поза и Action на риге
  tests/test_clip.py             клип и пакет против образца релиза
  tests/fixtures/                поза, каналы и заголовок образца
  tests/test_tools.py            хеши, сборка пакета, запуск Blender
  tests/blender_roundtrip.py     точность переноса на риге из .dae, превью
references/                      позы и проверки из Poseform
tools/poseform/                  клон Poseform (не в git проекта)
```
