#!/usr/bin/env bash
# Beacon of Hope — one-command server fixer (idempotent).
# Run over SSH (cPanel Terminal works too):
#   cd ~/dev_applications/beacon_of_hope && git pull origin main && bash scripts/apply-server-fix.sh
set -u
APP="$HOME/dev_applications/beacon_of_hope"
WWW="$HOME/public_html/beacon-of-hope"
BOT="$HOME/whatsapp-bot"
NODEBIN="/opt/alt/alt-nodejs22/root/usr/bin/node"
say(){ echo; echo "== $*"; }

say "1/5 Passenger overrides in $WWW/.htaccess"
if [ -f "$WWW/.htaccess" ]; then
  sed -i 's|PassengerNodejs "[^"]*"|PassengerNodejs "'"$NODEBIN"'"|' "$WWW/.htaccess"
  sed -i 's|PassengerStartupFile app.js|PassengerStartupFile server.cjs|' "$WWW/.htaccess"
  grep -q 'PassengerNodejs' "$WWW/.htaccess" || printf 'PassengerNodejs "%s"\n' "$NODEBIN" >> "$WWW/.htaccess"
  grep -q 'PassengerStartupFile' "$WWW/.htaccess" || echo 'PassengerStartupFile server.cjs' >> "$WWW/.htaccess"
  grep -E 'PassengerNodejs|PassengerStartupFile' "$WWW/.htaccess" | sed 's/^/  /'
else
  echo "  ! $WWW/.htaccess not found — check the app docroot in cPanel"
fi

say "2/5 git pull (new dashboard) + app restart"
cd "$APP"
if git rev-parse --git-dir >/dev/null 2>&1; then
  git pull origin main 2>&1 | sed 's/^/  /' | tail -3
else
  echo "  ! $APP is not a git clone (files were uploaded by scp) — nothing pulled."
  echo "    The assistant can push the new files directly over SSH; or clone it:"
  echo "      git clone https://github.com/AmungaLucas/beacon_of_hope.git $APP"
fi
mkdir -p "$APP/tmp" && touch "$APP/tmp/restart.txt"

say "3/5 bot workspace ($BOT)"
mkdir -p "$BOT"
cp -f "$APP/bot/bot.mjs" "$APP/bot/package.json" "$APP/bot/package-lock.json" "$BOT/" 2>/dev/null || echo "  ! repo bot/ files missing — run this script after git pull"
cp -f "$APP/bot/start-bot.sh" "$BOT/" && chmod +x "$BOT/start-bot.sh"
# make sure the launcher uses a node binary that exists (host npm/node wrappers are broken)
sed -i 's|nohup node bot.mjs|nohup '"$NODEBIN"' bot.mjs|' "$BOT/start-bot.sh"
grep -q "$NODEBIN" "$BOT/start-bot.sh" && echo "  launcher uses $NODEBIN"
if [ ! -d "$BOT/node_modules/baileys" ]; then
  if [ -f "$APP/bot/node_modules.zip" ]; then
    (cd "$BOT" && { unzip -oq "$APP/bot/node_modules.zip" 2>/dev/null || python3 -m zipfile -e "$APP/bot/node_modules.zip" .; })
    echo "  node_modules unpacked: $(ls "$BOT/node_modules" | wc -l) packages"
  else
    echo "  ! $APP/bot/node_modules.zip missing — git pull first"
  fi
fi

say "4/5 start bot (watchdog-safe)"
if pgrep -f "node bot.mjs" >/dev/null; then
  echo "  already running: pid $(pgrep -f 'node bot.mjs')"
else
  (cd "$BOT" && setsid nohup ./start-bot.sh > bot-boot.log 2>&1 < /dev/null &)
  sleep 3
  if pgrep -f "node bot.mjs" >/dev/null; then echo "  bot started (pid $(pgrep -f 'node bot.mjs'))"; else echo "  ! see $BOT/bot-boot.log and $BOT/bot.log"; fi
fi

say "5/5 verify live"
sleep 6
curl -s -o /dev/null -w "  health:   %{http_code}  (want 200)\n" https://beacon.jobready.co.ke/api/v1/health
curl -s -o /dev/null -w "  database: %{http_code}  (want 200)\n" https://beacon.jobready.co.ke/api/v1/health/database
curl -s -o /dev/null -w "  admin:    %{http_code}  (want 200)\n" https://beacon.jobready.co.ke/admin
if [ -f "$BOT/qr.png" ]; then
  echo "  QR READY: cPanel -> File Manager -> whatsapp-bot/qr.png (scan within ~60s)"
else
  echo "  QR not written yet — give it ~20s, then open $BOT/qr.png (bot regenerates until paired)"
fi
echo
echo "Done. If health is not 200, run this script once more (it is idempotent)."
