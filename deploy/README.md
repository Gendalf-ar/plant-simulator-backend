# Запуск игры на своём компьютере (Intel NUC) или VPS

Игра, сервер, бот и копии сохранений запускаются одной командой в Docker. После перезагрузки всё включается само.

Игроки ─ `https://…` ─ Tailscale Funnel (или Caddy) ─ сервер игры ─ файл сохранений ─ копия раз в сутки

| Где запускаете | Режим в `.env` | Что нужно |
| --- | --- | --- |
| Домашний компьютер | `COMPOSE_PROFILES=tailscale` | бесплатный аккаунт Tailscale. Домен и настройка роутера не нужны |
| VPS или дом с «белым» IP | `COMPOSE_PROFILES=caddy` | домен и открытые порты 80 и 443 |

Компьютер должен быть включён всегда: пока он выключен, игра работает только у тех, у кого она уже открыта, а бот молчит.

## 1. Подготовьте компьютер

**Ubuntu Server 24.04 – лучший вариант.** Он сам включает игру после сбоя питания, входить в систему не нужно.
Установка Ubuntu стирает диск. Сначала сохраните с него всё нужное. Затем:

```bash
sudo apt update
sudo apt install -y git docker.io docker-compose-v2 docker-buildx
sudo usermod -aG docker $USER
```

Выйдите из системы и войдите снова, чтобы команда `docker` заработала без `sudo`.

**Windows 10/11.** Установите [Git](https://git-scm.com/downloads) и [Docker Desktop](https://www.docker.com/products/docker-desktop/), включите в нём запуск при входе в систему и отключите сон Windows.
Docker Desktop работает только после входа пользователя, поэтому после отключения света игру придётся запускать вручную.

В BIOS (клавиша F2 при включении) найдите настройку питания после сбоя (After Power Failure) и выберите включение (Power On). Подключите компьютер к роутеру кабелем.

## 2. Скачайте игру

Обе папки должны лежать рядом:

```bash
git clone -b fix/gameplay-bugs https://github.com/Gendalf-ar/plant-simulator-frontend.git
git clone https://github.com/Gendalf-ar/plant-simulator-backend.git
cd plant-simulator-backend
cp deploy/env.example .env
```

Все следующие команды выполняйте в папке `plant-simulator-backend`.

## 3. Настройте Tailscale

1. Зарегистрируйтесь на [tailscale.com](https://tailscale.com).
2. На странице [DNS](https://login.tailscale.com/admin/dns) включите **MagicDNS** и **HTTPS Certificates**.
3. На странице [Access controls](https://login.tailscale.com/admin/acls) откройте **Definitions → Node attributes**. Нужна строка, где цель `autogroup:member`, а атрибут `funnel`: она разрешает открывать адрес для всего интернета. Если её нет, добавьте. То же самое можно сделать в **JSON editor**, вставив перед последней скобкой `}`:

   ```json
   "nodeAttrs": [
     { "target": ["autogroup:member"], "attr": ["funnel"] },
   ],
   ```

4. На странице [Keys](https://login.tailscale.com/admin/settings/keys) создайте ключ (**Generate auth key**) без тегов.

## 4. Впишите настройки

Откройте `.env` (`nano .env`, в Windows – Блокнот) и заполните:

- `BOT_TOKEN` – токен от [@BotFather](https://t.me/BotFather);
- `TS_AUTHKEY` – ключ из шага 3.

Если этот бот уже запущен на другом компьютере, остановите его там: два сервера с одним токеном мешают друг другу.

## 5. Запустите

```bash
docker compose up -d --build
docker compose exec tailscale tailscale funnel status
```

Вторая команда покажет адрес вида `https://plant-game.ваше-имя.ts.net`. Впишите его в `.env` в `GAME_URL` и примените:

```bash
docker compose up -d
```

Первый раз адрес может заработать только через 10 минут.

На странице [Machines](https://login.tailscale.com/admin/machines) откройте меню `plant-game` и выберите **Disable key expiry**. Иначе через 180 дней игра станет недоступна.

## 6. Проверьте

1. `docker compose ps` – у `app` и `backup` должно быть `healthy`.
2. Откройте адрес на телефоне **через мобильный интернет**, а не домашний Wi-Fi.
3. Напишите боту `/start` и нажмите «Играть».

## 7. Защитите сервер

Когда вход по ключу SSH уже работает, закройте вход по паролю и включите файрвол. В Ubuntu:

```bash
sudo bash deploy/protect.sh
```

После этого войти можно только по ключу и только из домашней сети. Со своим доменом добавьте `--web`. Отмена: `sudo bash deploy/protect.sh --undo`.
Если ключ потеряется, подключите к серверу монитор с клавиатурой: там пароль работает всегда.

Раз в месяц обновляйте Docker-образы, система обновляется сама:

```bash
docker compose pull --ignore-buildable && docker compose build --pull && docker compose up -d
```

## Каждый день

| Что нужно | Команда |
| --- | --- |
| Посмотреть, что происходит | `docker compose logs -f app` |
| Остановить | `docker compose down` |
| Запустить | `docker compose up -d` |
| Обновить игру | `git pull`, `git -C ../plant-simulator-frontend pull`, `docker compose up -d --build` |

Не добавляйте к `docker compose down` ключ `-v`: он удалит сохранения игроков.

## Копии сохранений

Копия делается сразу после запуска и потом раз в сутки, хранятся 14 последних. Они лежат в папке `backups`.
Если диск сломается, пропадут и они, поэтому лучше указать в `BACKUP_DIR` папку на другом диске или иногда копировать `backups` на другой компьютер.
В Linux эта папка должна существовать и принадлежать пользователю с номером 1000: `sudo chown 1000:1000 папка`.

Для Windows есть готовый скрипт `deploy/copy-backups.ps1`: каждый день он забирает свежую копию с сервера и проверяет её. Положите его в отдельную папку и выполните там:

```powershell
powershell -ExecutionPolicy Bypass -File copy-backups.ps1 -Server garden@192.168.1.50 -Install
```

Сделать копию сейчас:

```bash
docker compose exec backup node scripts/backup.ts
```

Вернуть сохранения из копии (первая команда покажет список):

```bash
docker compose exec backup node scripts/restore.ts
docker compose stop app backup
docker compose run --rm --no-deps backup node scripts/restore.ts game-2026-01-31_03-00-00.db
docker compose up -d
```

Сохранения, которые были до восстановления, останутся рядом в файле `game.db.before-restore`.

## Свой домен вместо Tailscale

Направьте домен на IP компьютера, откройте порты 80 и 443 (дома – пробросьте их в роутере), а в `.env` укажите:

```
COMPOSE_PROFILES=caddy
DOMAIN=garden.example.com
GAME_URL=https://garden.example.com
```

Перед сменой режима выполните `docker compose down`, затем `docker compose up -d`. Сертификат для HTTPS Caddy получит и продлит сам.

Чтобы переехать на другой компьютер, запустите там игру, положите файл из `backups` в такую же папку и восстановите его командами выше. На старом компьютере игру перед этим остановите.

## Если не работает

- **Адрес не показывается.** `docker compose logs tailscale`. Чаще всего ключ истёк или не включены HTTPS и Funnel из шага 3. Новый ключ впишите в `.env` и повторите `docker compose up -d`.
- **Адрес открывается дома, но не у других.** Провайдер может ограничивать Tailscale. Тогда нужен свой домен или VPS, файлы для них те же.
- **В `docker compose ps` у `backup` стоит `unhealthy`.** `docker compose logs backup` покажет причину, обычно это права на папку с копиями.
- **Бот молчит.** `docker compose logs app`. Проверьте `BOT_TOKEN` и доступ компьютера к `api.telegram.org`.
