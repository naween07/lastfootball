#!/bin/bash
set -e

# lastfootball.com deploy, mirroring DEPLOY.md.
#
# Lives on the server rather than inside the workflow so it can be read, and
# run by hand, during an incident when GitHub is not the place you want to be.
#
# Install at /root/deploy-website.sh and chmod +x.

cd /var/www/lastfootball

LOCK_BEFORE=$(md5sum package-lock.json 2>/dev/null | cut -d' ' -f1)

echo "== pulling =="
git pull origin main

LOCK_AFTER=$(md5sum package-lock.json 2>/dev/null | cut -d' ' -f1)
if [ "$LOCK_BEFORE" != "$LOCK_AFTER" ]; then
  echo "== package-lock.json changed, installing =="
  npm ci
fi

# vite build empties its output directory BEFORE it writes anything, so it must
# never target the live dist: the site would be blank for the length of the
# build, and stay blank if the build failed. Build beside it, check, then swap.
echo "== building into dist.new =="
npx vite build --outDir dist.new --emptyOutDir

test -f dist.new/index.html || { echo "STOP: no index.html in dist.new"; exit 1; }

echo "== swapping =="
mv dist "dist.old.$(date +%F-%H%M)"
mv dist.new dist

# server/index.mjs writes the sitemap, the IndexNow key and ~2,500 prerendered
# article and hub pages INTO dist at runtime. A fresh build carries none of
# them, so the service has to restart to write them back. They take about five
# minutes to reappear -- counting them sooner returns 0 and looks exactly like
# a failed deploy.
echo "== restarting lastfootball-api =="
systemctl restart lastfootball-api
sleep 5
systemctl is-active lastfootball-api

curl -sS -o /dev/null -w "home %{http_code}\n" https://lastfootball.com/

# Two rollback copies are enough; DEPLOY.md says the same. Fourteen had
# accumulated by December, at 730MB.
ls -dt dist.old.* 2>/dev/null | tail -n +3 | xargs -r rm -rf

echo "Deployment completed successfully"
