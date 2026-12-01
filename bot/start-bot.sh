#!/bin/bash
# Beacon of Hope WhatsApp bot launcher (cron-safe watchdog).
cd "$HOME/whatsapp-bot" || exit 1
if ! pgrep -f "node bot.mjs" > /dev/null; then
  nohup node bot.mjs >> "$HOME/whatsapp-bot/bot.log" 2>&1 < /dev/null &
  disown
  echo "started pid $!"
else
  echo "already running: $(pgrep -f 'node bot.mjs')"
fi
