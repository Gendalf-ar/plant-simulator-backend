#!/bin/bash
# Закрывает вход на домашний сервер (Ubuntu): SSH только по ключу и только из домашней сети.
# Запуск: sudo bash deploy/protect.sh    Отмена: sudo bash deploy/protect.sh --undo
set -euo pipefail

conf=/etc/ssh/sshd_config.d/00-plant-game.conf
[ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }

if [ "${1:-}" = --undo ]; then
  rm -f "$conf"
  systemctl reload ssh
  ufw disable
  echo "Отменено: вход по паролю снова работает, файрвол выключен"
  exit 0
fi

user=${SUDO_USER:?Запустите через sudo от своего пользователя}
keys=$(getent passwd "$user" | cut -d: -f6)/.ssh/authorized_keys
if ! ssh-keygen -lf "$keys" > /dev/null 2>&1; then
  echo "В $keys нет ключа. Сначала добавьте его, иначе войти будет нельзя"
  exit 1
fi

# Имя начинается с 00: SSH берёт первое найденное значение
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nMaxAuthTries 3\n' > "$conf"
if ! sshd -t; then
  rm -f "$conf"
  echo "SSH не принял настройки, ничего не изменено"
  exit 1
fi

for net in 192.168.0.0/16 10.0.0.0/8 172.16.0.0/12; do
  ufw allow from "$net" to any port 22 proto tcp > /dev/null
done
# Для запуска со своим доменом (caddy). Без него эти порты никто не слушает
if [ "${1:-}" = --web ]; then ufw allow 80,443/tcp > /dev/null; ufw allow 443/udp > /dev/null; fi
ufw default deny incoming > /dev/null
ufw default allow outgoing > /dev/null
ufw --force enable > /dev/null
systemctl reload ssh

sshd -T | grep -E '^(passwordauthentication|permitrootlogin|pubkeyauthentication) '
ufw status
echo "ГОТОВО: вход только по ключу из домашней сети"
