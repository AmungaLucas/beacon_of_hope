#!/bin/bash
# Beacon of Hope WhatsApp bot launcher (cron-safe watchdog).
# Jailshell namespaces /proc per session, so `pgrep` CANNOT see processes
# started by cron from an SSH session (or vice versa) — duplicates used to
# pile up and exhaust the account's process cap. The guard below instead
# checks the bot's heartbeat file (tmp/whatsapp-bot.json, touched every 20 s
# by the bot no matter what session it runs in) — plain filesystem, always
# visible.
HB="$HOME/dev_applications/beacon_of_hope/tmp/whatsapp-bot.json"
cd "$HOME/whatsapp-bot" || exit 1
NODEBIN="/opt/alt/alt-nodejs22/root/usr/bin/node"
if [ -f "$HB" ]; then
  AGE=$(( $(date +%s) - $(stat -c %Y "$HB" 2>/dev/null || echo 0) ))
  if [ "$AGE" -lt 120 ]; then
    echo "bot alive (heartbeat ${AGE}s old) — not starting a duplicate"
    exit 0
  fi
  echo "stale heartbeat (${AGE}s old) — previous bot is gone, starting"
fi
nohup "$NODEBIN" bot.mjs >> "$HOME/whatsapp-bot/bot.log" 2>&1 < /dev/null &
disown
echo "started pid $!"
