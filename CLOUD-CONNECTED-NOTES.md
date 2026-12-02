# Running the Matter bridge on a read-only / still-cloud-connected CGS2

This fork documents what changed to get [`matter/`](matter/) working on a CGS2
unit that differs from the upstream guide's assumptions in two ways:

1. **The device was never de-clouded** - it keeps talking to QingPing's cloud
   (the main [`README.md`](README.md)'s "Disabling Internet access" section
   was intentionally skipped). Only the Matter bridge was added.
2. **The firmware has a read-only root filesystem.** `/proc/cmdline` shows
   `root=/dev/rkflash0p8 rootfstype=squashfs` - `/`, `/etc`, `/etc/init.d`,
   `/etc/fstab` and `/etc/inittab` are all on a compressed, immutable
   squashfs image. This looks like a firmware revision QingPing shipped after
   the upstream guide was written, closing off exactly the kind of
   persistence the guide relies on (`deploy.sh` copying `S60matter` into
   `/etc/init.d/`). Only `/data` (`/userdata`, ext2) and `/oem` are writable.
   There is no A/B slot pair for the rootfs (`/dev/block/by-name/` lists a
   single `rootfs`, `backup` is a 2 MB partition, nowhere near big enough for
   a full image) - so there is no "old firmware" to roll back to on-device,
   and we did not attempt to flash one from outside given the brick risk.

Everything below only applies if your unit shows the same `rootfstype=squashfs`
in `/proc/cmdline`. If your rootfs is `ext2`/`ext4` and writable, just follow
the upstream [`DEPLOY.md`](DEPLOY.md) as-is - `deploy.sh` will work unmodified.

## 1. No `/root/.ssh` - stay on password auth

`/root` lives on the read-only squashfs, so `mkdir -p /root/.ssh` (DEPLOY.md
step 2) fails with `Read-only file system`. There is no way to get key-based
root login on this firmware; all commands below just use the default
`root`/`rockchip` password (e.g. via `sshpass`). As a side effect, dropbear
can't persist its host key either (`/etc/dropbear` is read-only), so it
generates a fresh one **every boot** - expect
`WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED` after every reboot. That's
the read-only rootfs, not a MITM attack; `ssh-keygen -R <ip>` and reconnect.

## 2. Deploying without `/etc/init.d` access

`deploy.sh`'s `cp $APP_DIR/S60matter /etc/init.d/S60matter` step fails for the
same reason. Push the files by hand instead:

```sh
HOST=root@<device-ip>
sshpass -p rockchip ssh $HOST 'mkdir -p /data/matter-app/src /data/matter'

# Node 20 - don't ship node.tar.xz to the device and unxz there: the device's
# /userdata partition is tiny (~148 MB) and xz decompression is CPU-heavy
# enough to starve the hardware watchdog (watchdog0) and reboot the device
# mid-extract. Extract locally and copy just the ~97 MB `bin/node` binary -
# nothing else (npm/corepack/headers/docs) is needed since the app is a
# single esbuild bundle with no native deps.
tar -xJf node-v20.20.2-linux-arm64.tar.xz
sshpass -p rockchip scp node-v20.20.2-linux-arm64/bin/node $HOST:/data/node/bin/node
sshpass -p rockchip ssh $HOST 'chmod 0755 /data/node/bin/node'

(cd matter && npm install && npm run build)
sshpass -p rockchip scp matter/dist/qp-air-quality.mjs $HOST:/data/matter-app/src/qp-air-quality.mjs
sshpass -p rockchip scp matter/S60matter $HOST:/data/matter-app/S60matter
```

## 3. Boot persistence without `/etc/init.d`

`/etc/init.d`, `/etc/fstab` and `/etc/inittab` are all read-only, and there is
no cron daemon pre-installed (so no `@reboot`-style trick either) - there is
no way to add a *new* boot-time hook on this firmware.

There is, however, an **existing, writable** one: `/oem`
(`/dev/block/by-name/oem`, ext2, mounted `rw`) has a `/qingping -> /oem`
symlink, and `/etc/init.d/S50launcher` - part of the stock, immutable image -
does `source /qingping/bin/start.sh` on every boot, after networking is up.
That file itself lives on `/oem`, so it's fully writable
(`-rwxrwxrwx`, confirmed with `touch /oem/__test`).

Back it up, then append (don't edit the existing lines - this script also
powers the CO2/PM sensors, brings up `wpa_supplicant` and feeds the hardware
watchdog):

```sh
sshpass -p rockchip ssh $HOST 'cp /qingping/bin/start.sh /data/start.sh.orig.bak'
sshpass -p rockchip ssh $HOST 'cat >> /qingping/bin/start.sh << "EOF"

# --- qp-matter: CGS2 -> Matter bridge (appended, non-invasive) ---
if [ -f /data/matter-app/S60matter ]; then
  QP_STALE_AFTER_S=960 sh /data/matter-app/S60matter start &
fi
EOF'
```

**Gotcha:** `start.sh` itself runs `chmod 666 /data/* -R` near the top, on
*every* boot - stripping the exec bit off `S60matter` and the `node` binary
before our appended block even runs. Two things make this harmless:

- We call it as `sh /data/matter-app/S60matter start`, not
  `/data/matter-app/S60matter start` - running a script through `sh` only
  needs *read* permission, not *execute*.
- `S60matter`'s own `start()` function already does
  `chmod 0755 "$NODE"; chmod -R u+rwX,go+rX "$NODE_PREFIX" "$APP_DIR" "$STATE_DIR"`
  before it execs node (originally written for an unrelated fsck-driven
  permission bug on `/userdata` - turned out to double as the fix here too).

Using `[ -x ... ]` instead of `[ -f ... ]` in the guard above will silently
never fire, since the file is never executable by the time `start.sh` checks
it. (Silent, because `if [ -x ... ]; then ...; fi` with no `else` just skips
the block - nothing is logged.)

Verified by rebooting the device twice: first attempt (with `-x` / direct
exec) produced no bridge process at all; after switching to `-f` / `sh
... start`, the bridge comes up automatically on every boot.

## 4. Reading sensor data on a still-cloud-connected device

`matter/src/sensors.mjs` originally read the latest row from
`table_host_cache_data`. That table is QingSnow2App's **upload cache**: once
the device successfully syncs a reading to QingPing's cloud, the row is
deleted. On a de-clouded device that sync never succeeds, so the table just
accumulates rows and "latest row" always works. On a device that still has
internet access, the table is empty almost all the time - the bridge saw this
as permanently stale/`null` readings in Apple Home.

Fix: read the per-metric history tables instead
(`table_temp_data`, `table_humi_data`, `table_pm25_data`, `table_pm10_data`,
`table_co2e_data`, `table_tvoc_data`, `table_noise_data`). These are
append-only logs that the cloud sync never clears, so they work regardless of
whether the device is de-clouded or not. The five-level status fields used
for the Matter `AirQualityEnum` aren't in those tables, so we still read them
from `table_host_cache_data` opportunistically, falling back to "Good" (0)
when that cache happens to be empty. See the diff in
[`matter/src/sensors.mjs`](matter/src/sensors.mjs).

## 5. Staleness threshold

Without a custom `/data/etc/settings.ini` (again: intentionally not applied
here), QingSnow2App writes a new batch to its history tables every **900 s
(15 min)** on this unit - confirmed by comparing consecutive `table_temp_data`
timestamps (`11:15`, `11:30`, `11:45`, `12:00`, `12:15`, ...). The default
`QP_STALE_AFTER_S=300` would mark the reading stale for 10 of every 15
minutes. The appended `start.sh` block above sets `QP_STALE_AFTER_S=960`
(a bit over 900 s) to cover the regular gap without masking a genuinely dead
sensor for too long. If you *do* set a custom `save_history_interval` in
`settings.ini`, lower this back down accordingly.

## Summary of files changed from upstream

- [`matter/src/sensors.mjs`](matter/src/sensors.mjs) - read per-metric tables
  instead of the upload cache (section 4).
- This file, plus the manual `/oem/bin/start.sh` append from section 3, which
  lives on the device, not in this repo (every CGS2 unit needs it applied by
  hand via SSH - there's nothing to `git` on the device side).

Everything else - `matter/S60matter`, `matter/deploy.sh`, `tools/` - is
unchanged and still useful: `deploy.sh`/`deploy-ctl.sh` remain the right tools
on any unit whose rootfs is still writable.
