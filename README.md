# Chumpy for PC

Десктопная версия [Chumpy](https://github.com/ChumpyXray/Chumpy) — клиента Xray для VLESS и не только. Тот же визуальный язык (Material 3 Expressive: «печенька»-кнопка, акценты, обои, Twemoji-флаги, иконки Material Symbols), но с интерфейсом, рассчитанным на мышь и клавиатуру. Windows, macOS, Linux.

## Быстрый старт

```shell
npm install
npm run fetch-core     # скачает Xray-core для вашей ОС в resources/core
npm start
```

Сборка установщика: `npm run dist` (NSIS + portable для Windows, AppImage/deb для Linux, dmg для macOS).
Тесты ядра (парсеры, подписки, конфиг): `npm test`.
Интерфейс можно открыть и в обычном браузере (`src/renderer/index.html`) — подставится мок-API.

## Что умеет

**Как в Android-версии:** ссылки vless / vmess / trojan / ss / socks / hysteria2; подписки (Base64, список ссылок, JSON-конфиги Xray); заголовки провайдера (`profile-title`, `subscription-userinfo`, `profile-update-interval`, `profile-logo`, `announce`, `support-url`…); `chumpy://add/<url>`; режим совместимости с Happ; Reality, XHTTP, gRPC, WS, HTTPUpgrade, mKCP; обход по регионам (RU, CN, IR, AF, ID, TR, BR); свои списки direct/proxy/block; реальная задержка серверов; темы (авто/светлая/тёмная/AMOLED), акценты (в т.ч. радуга и свой цвет), обои, шрифты, маскировка адресов, RU/EN.

**Только для ПК:**
- Боковая навигация, адаптивная двухколонная главная, живой график скорости, статистика за 14 дней.
- Палитра команд **Ctrl+K** (подключение, переходы, смена региона/темы, выбор сервера).
- **Ctrl+V** — импорт ссылок или подписки из буфера; drag & drop ссылок, URL подписок и файлов.
- Глобальная горячая клавиша (по умолчанию Ctrl+Shift+C), `Alt+1…6` — страницы.
- Системный трей, автозапуск, запуск свёрнутым, автоподключение, закрытие в трей.
- Автоматический системный прокси: Windows (реестр, без админа), macOS (`networksetup`), GNOME (`gsettings`); при выходе и сбое ядра прокси снимается.
- Правила по именам процессов, общий доступ к прокси из LAN, резервная копия в JSON.
- Режим **TUN** (Windows).

## Режимы

| Режим | Что делает |
| --- | --- |
| Системный прокси | Запускает ядро и включает системный прокси (HTTP + SOCKS). |
| TUN | Виртуальный адаптер `chumpy0`, весь трафик через него. Нужны права администратора и `wintun.dll` рядом с `xray.exe`. |
| Только ядро | Ядро слушает `127.0.0.1:10808` (SOCKS5) / `:10809` (HTTP), системные настройки не трогаются. |

## Что НЕ проверено

Проект собран без доступа к сети и без запуска в Electron, поэтому:

- Парсеры, сборка конфига и разбор подписок покрыты тестами (`npm test`), UI проверен в Chromium с мок-API.
- **Не проверено на реальном железе:** запуск в Electron, подключение через настоящий Xray, установка системного прокси, статистика через `xray api statsquery`.
- **TUN — экспериментально.** Маршруты и привязка исходящих к физическому интерфейсу (`sockopt.interface`) написаны по документации Xray; проверьте на своей машине. IPv6-only серверы в TUN не поддержаны. Если `wintun.dll` нет в архиве ядра, возьмите его с [wintun.net](https://www.wintun.net).
- Правила по процессам требуют сборки Xray с поддержкой маршрутизации по процессам.
- Региональные правила используют теги `geosite:category-*`/`geoip:*` из файлов в `resources/` (взяты из Android-версии) плюс регулярки по доменным зонам.
- Иконка и обои — ваши; замените `resources/icon.png` / `.ico` при желании.

## Структура

```
main.js, preload.js            Electron: окно, трей, IPC, жизненный цикл
src/core/links.js              парсеры share-ссылок
src/core/subscription.js       загрузка и разбор подписок
src/core/xrayConfig.js         профиль → JSON для Xray
src/core/xrayManager.js        процесс ядра, статистика, пинг
src/core/sysproxy.js, tun.js   системный прокси и TUN
src/renderer/                  интерфейс (без фреймворков и сборки)
scripts/fetch-xray.js          загрузка Xray-core
```

## Благодарности и лицензия

Основано на [Chumpy](https://github.com/ChumpyXray/Chumpy) (MIT); парсеры ссылок — по мотивам v2rayNG (Apache-2.0); движок — [Xray-core](https://github.com/XTLS/Xray-core); иконки — Material Symbols; флаги — Twemoji (CC-BY 4.0); шрифт — Inter. Лицензия MIT.
