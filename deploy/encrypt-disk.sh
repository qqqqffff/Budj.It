#!/usr/bin/env bash
# Encrypts the server's system disk in place, over SSH. Read disk_encryption.md
# first: it gives the order, what each step shows, and what to do when one fails.
#
# For Debian 13 with UEFI, a GPT disk, and "/" as a plain ext4 partition that also
# holds /boot. It refuses anything else. Every step can be repeated.
set -euo pipefail

STATE=/etc/encrypt-disk            # what the steps know about the disk
MAPPED=root_crypt                  # /dev/mapper name of the encrypted "/"
SWAP_MAPPED=swap_crypt
BOOT_MIB=1024                      # size of the new /boot
SPARE_MIB=64                       # left free behind "/": encryption needs 32
PORT=2222                          # SSH port before the disk is unlocked
UNIT=encrypt-disk                  # the systemd unit that encrypts
INITRAMFS=/etc/initramfs-tools

die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  NO    %s\n' "$*"; problems=$((problems + 1)); }
note() { printf '  note  %s\n' "$*"; }
confirm() {
  local answer
  read -r -p "$1 Type yes to go on: " answer </dev/tty || answer=""
  [[ "$answer" == yes ]] || die "nothing was changed"
}

usage() {
  cat <<'USAGE'
Usage: sudo ./encrypt-disk.sh COMMAND

  check           Look at the server. Changes nothing
  backup DIR KEY  Stop Docker, write an encrypted copy of the system to DIR (on another
                  disk), start Docker. KEY is your age PUBLIC key (age1…)
  prepare         Install what is needed, and get ready for "shrink-disk" at the next start
  boot            After shrink-disk: move /boot to its own partition
  encrypt         Get ready for "encrypt-disk" at the next start
  run             After encrypt-disk: encrypt everything while the server is in use
  status          How far it is
  finish          Encrypt swap, save the key header, and tidy up
  cancel          Undo "prepare" or "encrypt", as long as the disk is not encrypted
USAGE
}

# ── What the disk looks like ────────────────────────────────────────────────

attr() { lsblk -dnro "$2" "$1" 2>/dev/null; }
by_partuuid() { readlink -f "/dev/disk/by-partuuid/$1"; }
is_luks() { cryptsetup isLuks "$1" 2>/dev/null; }

# The partition "/" is on, whether or not it is encrypted already.
find_root() {
  local source; source="$(findmnt -nro SOURCE /)"
  if [[ "$source" == "/dev/mapper/$MAPPED" ]]; then
    # shellcheck disable=SC1091
    source "$STATE/disk"; by_partuuid "$ROOT_PARTUUID"
  else readlink -f "$source"; fi
}

load_state() {
  [[ -f "$STATE/disk" ]] || die "run prepare first"
  # shellcheck disable=SC1091
  source "$STATE/disk"
  ROOT="$(by_partuuid "$ROOT_PARTUUID")"
  [[ -b "$ROOT" ]] || die "the partition of / is gone: $ROOT_PARTUUID"
}

fs_sectors() { dumpe2fs -h "$1" 2>/dev/null | awk '/^Block count:/ { c = $3 } /^Block size:/ { s = $3 } END { printf "%.0f", c * s / 512 }'; }

check() {
  problems=0
  local root type disk parent
  root="$(find_root)"
  say "System:"
  # shellcheck disable=SC1091
  if (source /etc/os-release; [[ "$ID" == debian && "$VERSION_ID" == 13 ]]); then ok "Debian 13"; else bad "this was tested on Debian 13 only"; fi
  if [[ -d /sys/firmware/efi ]]; then ok "starts with UEFI"; else bad "starts without UEFI, which this script cannot handle"; fi
  if command -v update-initramfs >/dev/null && [[ "$(dpkg-query -W -f '${Status}' dracut 2>/dev/null || true)" != 'install ok'* ]]; then ok "initramfs-tools"; else bad "initramfs-tools is not in use"; fi
  if [[ "$(uname -m)" == x86_64 ]]; then ok "x86_64"; else bad "only x86_64 is supported"; fi
  if grep -qw aes /proc/cpuinfo; then ok "the processor encrypts in hardware"; else note "the processor has no AES instructions: the disk will become slower"; fi

  say "Disk:"
  type="$(attr "$root" TYPE)"
  parent="$(lsblk -dnro PKNAME "$root" 2>/dev/null || true)"; disk="/dev/$parent"
  if is_luks "$root"; then note "$root is encrypted already, or being encrypted (see: status)"
  elif [[ "$type" == part && "$(findmnt -nro FSTYPE /)" == ext4 && -n "$parent" ]]; then ok "/ is ext4 on $root"
  else bad "/ is on $root ($type, $(findmnt -nro FSTYPE /)): only ext4 directly on a partition is supported"; fi
  if [[ "$(attr "$disk" PTTYPE)" == gpt ]]; then ok "$disk has a GPT partition table"; else bad "$disk has no GPT partition table"; fi
  if awk '$2 == "/" && $1 ~ /^UUID=/ { found = 1 } END { exit !found }' /etc/fstab; then ok "/etc/fstab names / by UUID"; else bad "/etc/fstab must name / as UUID=…"; fi
  if grep -q 'root=UUID=' /proc/cmdline; then ok "the kernel finds / by UUID"; else bad "the kernel does not find / by UUID (/proc/cmdline)"; fi
  if mountpoint -q /boot && [[ ! -f "$STATE/disk" ]]; then bad "/boot is a partition already, which this script does not expect"; fi
  if mountpoint -q /boot/efi; then ok "/boot/efi is mounted"; else bad "/boot/efi is not mounted"; fi
  local free; free="$(df --output=avail -BM / | tail -1 | tr -dc 0-9)"
  if ((free > 4 * BOOT_MIB)); then ok "$((free / 1024)) GiB free on /"; else bad "only $free MiB free on /; $((4 * BOOT_MIB)) are needed"; fi
  lsblk -o NAME,TYPE,FSTYPE,SIZE,MOUNTPOINTS "$disk"

  say "Network, for unlocking over SSH:"
  local iface keys peers peer; iface="$(default_iface)"
  if [[ -n "$iface" && -e "/sys/class/net/$iface/device" && ! -e "/sys/class/net/$iface/wireless" ]]; then ok "$iface, $(network_line)"
  else bad "the default route uses \"$iface\", which is not a plain network cable"; fi
  keys="$(user_keys)"
  if [[ -n "$keys" ]]; then ok "$(wc -l <<<"$keys") SSH key(s) of $(login_user) will be able to connect"
  else bad "no SSH key in ~$(login_user)/.ssh/authorized_keys. On your computer run: ssh-copy-id $(login_user)@SERVER"; fi
  peers="$(ss -Hnt state established '( sport = :22 )' 2>/dev/null | awk '{ print $4 }' | sed -E 's/:[0-9]+$//; s/^\[(::ffff:)?//; s/\]$//' | sort -u)"
  for peer in $peers; do
    if grep -q ' via \| dev lo ' <<<"$(ip route get "$peer" 2>/dev/null)"; then
      note "you are connected from $peer, which is not on the server's own network. Before the disk is unlocked no VPN or tunnel runs on the server: make sure you can reach port $PORT of $(network_address) some other way"
    fi
  done

  if ((problems)); then say ""; say "$problems thing(s) to solve first."; return 1; fi
  say ""; say "Everything needed is there."
}

# ── Network before the disk is unlocked ─────────────────────────────────────

login_user() { printf '%s' "${SUDO_USER:-root}"; }
default_iface() { ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }'; }
network_address() { ip -4 -o addr show dev "$(default_iface)" scope global | awk '{ sub("/.*", "", $4); print $4; exit }'; }

# The address the server has now, fixed: asking DHCP that early can give another one.
network_line() {
  local iface address gateway mask
  iface="$(default_iface)"
  read -r address mask < <(ip -4 -o addr show dev "$iface" scope global | awk '{ split($4, a, "/"); print a[1], a[2]; exit }')
  gateway="$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }')"
  mask="$(python3 -I -c 'import ipaddress, sys; print(ipaddress.ip_network("0.0.0.0/" + sys.argv[1]).netmask)' "$mask")"
  printf '%s::%s:%s:%s:%s:off' "$address" "$gateway" "$mask" "$(hostname -s)" "$iface"
}

# Without options such as command="…", which would not work that early.
user_keys() {
  local home; home="$(getent passwd "$(login_user)" | cut -d: -f6)"
  grep -E '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) ' "$home/.ssh/authorized_keys" 2>/dev/null || true
}

# ── Backup ──────────────────────────────────────────────────────────────────

backup() {
  local dir="${1:-}" key="${2:-}"
  [[ -d "$dir" ]] || die "backup needs an existing folder on another disk"
  [[ "$key" =~ ^age1[0-9a-z]{58}$ ]] || die "backup needs your age PUBLIC key: it starts with age1"
  command -v age zstd >/dev/null || die "install age and zstd first: sudo apt-get install age zstd"
  local disk; disk="$(attr "$(find_root)" PKNAME)"
  if grep -qxF "$disk" <<<"$(lsblk -snro NAME "$(findmnt -nro SOURCE --target "$dir")" 2>/dev/null)"; then die "$dir is on the disk that will be encrypted"; fi
  local used free; used="$(df --output=used -BM / | tail -1 | tr -dc 0-9)"; free="$(df --output=avail -BM "$dir" | tail -1 | tr -dc 0-9)"
  ((free > used)) || die "$dir has $free MiB free, and / uses $used MiB"
  confirm "Apollo SFS and Budj.It are offline until this is done ($((used / 1024 + 1)) GiB to copy)."

  local base; base="$dir/system-$(date +%Y%m%d-%H%M)"
  local disk_dev="/dev/$disk"
  umask 077
  { say "# sfdisk --dump $disk_dev"; sfdisk --dump "$disk_dev"; say "# blkid"; blkid; say "# /etc/fstab"; cat /etc/fstab; } >"$base.layout.txt"
  if systemctl is-active -q docker; then
    trap 'systemctl start docker' EXIT
    systemctl stop docker.socket docker
  fi
  say "Copying…"
  # Each filesystem by name: other disks, /proc and the like stay out.
  local -a paths=(.); ! mountpoint -q /boot || paths+=(./boot); ! mountpoint -q /boot/efi || paths+=(./boot/efi)
  local rc=0
  tar --one-file-system --acls --xattrs --numeric-owner --warning=no-file-changed --warning=no-file-ignored -C / -cpf - "${paths[@]}" \
    | zstd -q -T0 | age -r "$key" -o "$base.tar.zst.age" || rc=$?
  # tar answers 1 when a file, such as a log, changed while it was read.
  ((rc <= 1)) || { rm -f "$base.tar.zst.age"; die "the copy failed ($rc)"; }
  sync -f "$dir"
  (cd "$dir" && sha256sum "$(basename "$base").tar.zst.age" >"$base.sha256")
  say "Written: $base.tar.zst.age ($(du -h "$base.tar.zst.age" | cut -f1))"
  say "Copy the three files $base.* to your own computer and check there that your private key opens it (disk_encryption.md)."
}

# ── Steps ───────────────────────────────────────────────────────────────────

prepare() {
  check || die "solve the points marked NO first"
  is_luks "$(find_root)" && die "the disk is encrypted already, or being encrypted"
  if ! [[ -f "$STATE/disk" ]]; then
    confirm "This installs packages and rebuilds the start-up files. The disk is not touched yet."
    local root disk size
    root="$(find_root)"; disk="/dev/$(attr "$root" PKNAME)"; size="$(blockdev --getsz "$root")"
    local new=$((size - BOOT_MIB * 2048)); new=$((new - new % 2048))
    install -d -m 0700 "$STATE"
    cat >"$STATE/disk.new" <<EOF
DISK_PTUUID=$(attr "$disk" PTUUID)
ROOT_PARTUUID=$(attr "$root" PARTUUID)
ROOT_UUID=$(attr "$root" UUID)
ROOT_NUMBER=$(attr "$root" PARTN)
ROOT_START=$(cat "/sys/class/block/$(basename "$root")/start")
ROOT_SECTORS=$new
FS_SECTORS=$((new - SPARE_MIB * 2048))
BOOT_SECTORS=$((BOOT_MIB * 2048))
BOOT_PARTUUID=$(cat /proc/sys/kernel/random/uuid)
EOF
    grep -q '=$' "$STATE/disk.new" && die "could not read the partition's details: $(grep '=$' "$STATE/disk.new" | tr '\n' ' ')"
    sfdisk --dump "$disk" >"$STATE/partitions.before"
    cp -a /etc/fstab "$STATE/fstab.before"
    mv "$STATE/disk.new" "$STATE/disk"
  fi
  load_state
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q cryptsetup systemd-cryptsetup cryptsetup-initramfs dropbear-initramfs fdisk e2fsprogs >/dev/null || die "the packages could not be installed"
  setup_ssh open
  setup_initramfs shrink
  say ""
  say "Ready. Fingerprint of the server when it answers on port $PORT:"
  dropbearkey -y -f /etc/dropbear/initramfs/dropbear_ed25519_host_key | grep Fingerprint
  say ""
  say "Next:  sudo reboot"
  say "Then, within 10 minutes, from your computer:  ssh -p $PORT root@$(network_address)"
  say "and type:  shrink-disk"
  say "If you cannot connect, wait: after 10 minutes the server starts as usual and nothing has changed."
}

# setup_ssh open|unlock: who may connect before the disk is unlocked, and to do what.
setup_ssh() {
  local options="" keys key; [[ "$1" == open ]] || options='no-port-forwarding,no-agent-forwarding,no-X11-forwarding,command="cryptroot-unlock" '
  keys="$(user_keys)"; [[ -n "$keys" ]] || die "no SSH key found for $(login_user)"
  while IFS= read -r key; do printf '%s%s\n' "$options" "$key"; done <<<"$keys" >/etc/dropbear/initramfs/authorized_keys
  chmod 0600 /etc/dropbear/initramfs/authorized_keys
  cat >/etc/dropbear/initramfs/dropbear.conf <<EOF
# Written by encrypt-disk.sh. Its own port, because its host key differs from the
# one of the running server.
DROPBEAR_OPTIONS="-p $PORT -s -j -k"
EOF
  cat >"$INITRAMFS/conf.d/unlock-over-ssh" <<EOF
# Written by encrypt-disk.sh: the network before the disk is unlocked.
IP=$(network_line)
EOF
}

# setup_initramfs shrink|encrypt|none: what the next start waits for.
setup_initramfs() {
  install -d "$INITRAMFS/hooks" "$INITRAMFS/scripts/init-premount"
  local module
  for module in dm_crypt aes xts; do grep -qxF "$module" "$INITRAMFS/modules" || echo "$module" >>"$INITRAMFS/modules"; done
  # Include the tools now, although nothing is encrypted yet.
  sed -i -E '/^#?CRYPTSETUP=/d' /etc/cryptsetup-initramfs/conf-hook
  echo 'CRYPTSETUP=y' >>/etc/cryptsetup-initramfs/conf-hook
  echo "$1" >"$STATE/next"

  cat >"$INITRAMFS/hooks/encrypt-disk" <<'EOF'
#!/bin/sh
# Written by encrypt-disk.sh, and removed by its last step.
[ "$1" = prereqs ] && exit 0
. /usr/share/initramfs-tools/hook-functions
for tool in e2fsck resize2fs dumpe2fs sfdisk blockdev blkid cryptsetup setsid; do copy_exec "$(command -v $tool)" /sbin; done
mkdir -p "$DESTDIR/etc/encrypt-disk"
cp /etc/encrypt-disk/disk /etc/encrypt-disk/next "$DESTDIR/etc/encrypt-disk/"
cp /etc/encrypt-disk/at-start "$DESTDIR/sbin/at-start"
chmod 755 "$DESTDIR/sbin/at-start"
ln -sf at-start "$DESTDIR/sbin/shrink-disk"
ln -sf at-start "$DESTDIR/sbin/encrypt-disk"
ln -sf at-start "$DESTDIR/sbin/skip-step"
EOF
  cat >"$INITRAMFS/scripts/init-premount/encrypt-disk" <<'EOF'
#!/bin/sh
# Written by encrypt-disk.sh, and removed by its last step.
[ "$1" = prereqs ] && { echo udev dropbear; exit 0; }
exec /sbin/at-start wait
EOF
  at_start_script >"$STATE/at-start"
  chmod 755 "$INITRAMFS/hooks/encrypt-disk" "$INITRAMFS/scripts/init-premount/encrypt-disk" "$STATE/at-start"
  rebuild_initramfs
}

rebuild_initramfs() {
  say "Rebuilding the start-up files…"
  local log; log="$(update-initramfs -u -k all 2>&1)" || { say "$log"; die "update-initramfs failed. Do not restart before this works"; }
  local image files driver; image="/boot/initrd.img-$(uname -r)"
  files="$(lsinitramfs "$image")"
  local wanted; for wanted in sbin/dropbear sbin/cryptsetup cryptroot-unlock dm-crypt.ko authorized_keys; do
    grep -q "$wanted" <<<"$files" || die "$wanted is missing from $image. Do not restart before this works"
  done
  driver="$(basename "$(readlink -f "/sys/class/net/$(default_iface)/device/driver/module")")"
  grep -qE "/${driver//[-_]/[-_]}\.ko" <<<"$files" || grep -qE "/${driver//[-_]/[-_]}\.ko" "/lib/modules/$(uname -r)/modules.builtin" ||
    die "the network driver $driver is missing from $image. Do not restart before this works"
}

# Runs before "/" is mounted, in a small shell without bash.
at_start_script() {
  cat <<'EOF'
#!/bin/sh
# Written by encrypt-disk.sh. Runs before "/" is mounted: as `wait` during the start,
# and as shrink-disk or encrypt-disk when someone types that over SSH.
. /etc/encrypt-disk/disk
NEXT=$(cat /etc/encrypt-disk/next)
RUN=/run/encrypt-disk
ROOT=$(blkid -t PARTUUID="$ROOT_PARTUUID" -o device)
mkdir -p $RUN

fail() { echo; echo "STOPPED: $*"; exit 1; }
is_luks() { cryptsetup isLuks "$ROOT" 2>/dev/null; }
sectors() { blockdev --getsz "$1"; }
fs_sectors() { dumpe2fs -h "$1" 2>/dev/null | awk '/^Block count:/ { c = $3 } /^Block size:/ { s = $3 } END { printf "%.0f", c * s / 512 }'; }
yes_or_stop() {
  printf '%s Type yes to go on: ' "$1"; read -r answer
  [ "$answer" = yes ] || { echo "Nothing was changed. To start the server as usual, type: skip-step"; exit 1; }
}

# The work goes on when the SSH connection breaks.
detached() {
  : >$RUN/log; rm -f $RUN/result; touch $RUN/busy
  setsid "$0" "$1" >>$RUN/log 2>&1 </dev/null &
  follow
}
follow() {
  tail -f $RUN/log & tail=$!
  while [ -e $RUN/busy ]; do sleep 1; done
  sleep 1; kill $tail 2>/dev/null
  [ "$(cat $RUN/result 2>/dev/null)" = ok ]
}
# The pause leaves time to read the last message before the start goes on.
finished() { echo "$1" >$RUN/result; rm -f $RUN/busy; [ "$1" != ok ] || { sleep 5; touch $RUN/go; }; }

wait_for_step() {
  is_luks && return 0
  if [ -b "$ROOT" ] && [ "$NEXT" != none ] && ! already_done; then
    echo "encrypt-disk: waiting 10 minutes for $NEXT-disk over SSH, then starting as usual"
    n=0
    while [ ! -e $RUN/go ]; do
      # Nobody there yet: count. Someone at work: wait.
      if [ ! -e $RUN/busy ] && [ ! -e $RUN/asking ]; then n=$((n + 1)); fi
      [ $n -lt 600 ] || break
      sleep 1
    done
  fi
  # Not encrypted (yet), so there is nothing to unlock at this start.
  is_luks || [ ! -e /cryptroot/crypttab ] || : >/cryptroot/crypttab
}

boot_exists() { blkid -t PARTUUID="$BOOT_PARTUUID" -o device >/dev/null 2>&1 || [ -e "/dev/disk/by-partuuid/$BOOT_PARTUUID" ] || sfdisk --dump "$(disk)" 2>/dev/null | grep -qi "$BOOT_PARTUUID"; }
already_done() { [ "$NEXT" = shrink ] && [ "$(sectors "$ROOT")" = "$ROOT_SECTORS" ] && boot_exists; }
disk() { name=$(basename "$ROOT"); echo "/dev/$(basename "$(dirname "$(readlink -f "/sys/class/block/$name")")")"; }

check_fs() {
  e2fsck -f -p "$ROOT"; [ $? -le 1 ] || return 1
}

shrink() {
  [ "$NEXT" = shrink ] || fail "this start is not for shrink-disk"
  is_luks && fail "the disk is encrypted already"
  [ ! -e $RUN/busy ] || { follow; return; }
  already_done && fail "this was done already. Type: skip-step"
  touch $RUN/asking
  yes_or_stop "This makes room behind / on $ROOT for a separate /boot. Do you have a tested backup?"
  detached shrink-work && echo "Done. The server starts now. Log in as usual and run: sudo ./encrypt-disk.sh boot"
}
shrink_work() {
  DISK=$(disk)
  echo "Checking the file system…"
  check_fs || { echo "STOPPED: the file system has errors that need a person: e2fsck -f $ROOT"; finished failed; return; }
  if [ "$(fs_sectors "$ROOT")" -gt "$FS_SECTORS" ]; then
    echo "Making the file system smaller. Do not turn the server off…"
    resize2fs "$ROOT" "${FS_SECTORS}s" || { echo "STOPPED: resize2fs failed"; finished failed; return; }
    check_fs || { echo "STOPPED: the file system has errors after resizing"; finished failed; return; }
  fi
  # Never cut the partition shorter than what is in it.
  [ "$(fs_sectors "$ROOT")" -le "$FS_SECTORS" ] || { echo "STOPPED: the file system is still too large"; finished failed; return; }
  sync
  if [ "$(sectors "$ROOT")" != "$ROOT_SECTORS" ]; then
    echo "Making the partition smaller…"
    echo "start=$ROOT_START, size=$ROOT_SECTORS" | sfdisk -q -N "$ROOT_NUMBER" "$DISK" || { echo "STOPPED: sfdisk failed"; finished failed; return; }
  fi
  if ! boot_exists; then
    echo "Adding the partition for /boot…"
    echo "start=$((ROOT_START + ROOT_SECTORS)), size=$BOOT_SECTORS, type=L, name=boot, uuid=$BOOT_PARTUUID" | sfdisk -q --append "$DISK" || { echo "STOPPED: sfdisk failed"; finished failed; return; }
  fi
  udevadm settle
  check_fs || { echo "STOPPED: the file system has errors"; finished failed; return; }
  finished ok
}

encrypt() {
  [ "$NEXT" = encrypt ] || fail "this start is not for encrypt-disk"
  [ ! -e $RUN/busy ] || { follow; return; }
  is_luks && fail "this was done already. Type: cryptroot-unlock"
  touch $RUN/asking
  yes_or_stop "From here on, $ROOT can only be read with the passphrase you choose now. Losing it means losing everything on the disk."
  trap 'stty echo 2>/dev/null' EXIT INT TERM
  while :; do
    stty -echo; printf 'New passphrase (at least 20 characters): '; read -r one; echo
    printf 'The same again: '; read -r two; echo; stty echo
    if [ "$one" != "$two" ]; then echo "They differ. Once more."
    elif [ ${#one} -lt 20 ]; then echo "Too short: several random words are easy to type and hard to guess."
    else break; fi
  done
  (umask 077; printf '%s' "$one" >$RUN/key)
  detached encrypt-work || return 1
  echo "Done. Now unlock it with that passphrase, as at every start from now on."
  n=0; while [ ! -p /lib/cryptsetup/passfifo ] && [ $n -lt 60 ]; do n=$((n + 1)); sleep 1; done
  sleep 1; rm -f $RUN/asking; exec cryptroot-unlock
}
encrypt_work() {
  echo "Checking the file system…"
  if ! check_fs; then echo "STOPPED: the file system has errors that need a person: e2fsck -f $ROOT"; rm -f $RUN/key; finished failed; return; fi
  # The header needs 32 MiB, taken from the free end of the partition.
  if [ $(($(fs_sectors "$ROOT") + 65536)) -gt "$(sectors "$ROOT")" ]; then echo "STOPPED: no room for the key header"; rm -f $RUN/key; finished failed; return; fi
  echo "Starting the encryption…"
  if cryptsetup reencrypt --batch-mode --encrypt --init-only --type luks2 --cipher aes-xts-plain64 --key-size 512 \
    --pbkdf argon2id --reduce-device-size 32M --key-file $RUN/key "$ROOT" && is_luks; then rm -f $RUN/key; udevadm settle; finished ok
  else echo "STOPPED: cryptsetup failed"; rm -f $RUN/key; finished failed; fi
}

case "$(basename "$0") $1" in
  *' wait') wait_for_step ;;
  *' shrink-work') shrink_work ;;
  *' encrypt-work') encrypt_work ;;
  shrink-disk*) shrink; rc=$?; rm -f $RUN/asking; exit $rc ;;
  encrypt-disk*) encrypt; rc=$?; rm -f $RUN/asking; exit $rc ;;
  skip-step*) [ ! -e $RUN/busy ] || fail "wait until it is done"; touch $RUN/go ;;
esac
EOF
}

boot() {
  load_state
  local part mount=/run/encrypt-disk-boot
  is_luks "$ROOT" && die "the disk is encrypted already"
  part="$(by_partuuid "$BOOT_PARTUUID")"
  [[ -b "$part" && "$(blockdev --getsz "$ROOT")" == "$ROOT_SECTORS" ]] || die "shrink-disk has not been done yet (see: prepare)"
  if ! mountpoint -q /boot; then
    confirm "This moves /boot to $part."
    [[ "$(attr "$part" FSTYPE)" == ext4 ]] || mkfs.ext4 -q -L boot "$part"
    mkdir -p "$mount"; mount "$part" "$mount"
    tar --one-file-system --acls --xattrs -C /boot -cpf - . | tar --acls --xattrs -C "$mount" -xpf -
    umount "$mount"; rmdir "$mount"
    local uuid; uuid="$(blkid -s UUID -o value "$part")"
    if ! grep -q "^UUID=$uuid " /etc/fstab; then
      { say "# /boot on its own partition, so that the rest of the disk can be encrypted (encrypt-disk.sh)"
        say "UUID=$uuid /boot ext4 defaults 0 2"; } >>/etc/fstab
    fi
    umount /boot/efi; systemctl daemon-reload; mount /boot; mount /boot/efi
  fi
  say "Installing the boot loader for it…"
  echo none >"$STATE/next"; rebuild_initramfs
  local log
  log="$(grub-install 2>&1)" || { say "$log"; die "grub-install failed. Do not restart before this works"; }
  log="$(update-grub 2>&1)" || { say "$log"; die "update-grub failed. Do not restart before this works"; }
  grep -q "$(blkid -s UUID -o value "$part")" /boot/efi/EFI/debian/grub.cfg || die "the boot loader does not look at the new /boot. Do not restart before this works"
  sync
  say "Done. Next:  sudo reboot    then log in as usual and run: sudo ./encrypt-disk.sh encrypt"
}

encrypt() {
  load_state
  is_luks "$ROOT" && die "the disk is encrypted already, or being encrypted. Next: run"
  mountpoint -q /boot || die "run boot first"
  # GRUB names the kernel without /boot once that is a partition.
  grep -q 'BOOT_IMAGE=/vmlinuz' /proc/cmdline || die "the server has not started from the new /boot yet. Restart it first"
  (($(fs_sectors "$ROOT") + 65536 <= $(blockdev --getsz "$ROOT"))) || die "the file system leaves no room for the key header"
  confirm "At the next start you choose the passphrase, and the encryption begins."
  if ! grep -q "^$MAPPED " /etc/crypttab 2>/dev/null; then
    say "$MAPPED PARTUUID=$ROOT_PARTUUID none luks,discard,initramfs" >>/etc/crypttab
  fi
  setup_ssh open
  setup_initramfs encrypt
  say ""
  say "Ready. Next:  sudo reboot"
  say "Then, within 10 minutes, from your computer:  ssh -p $PORT root@$(network_address)"
  say "and type:  encrypt-disk"
}

# Anything but a clear answer counts as "still encrypting".
reencrypting() {
  local dump; dump="$(cryptsetup luksDump "$1")" && [[ "$dump" == *"Data segments:"* ]] || return 0
  [[ "$dump" == *online-reencrypt* ]]
}

# From the header, so it is also right after a restart: "42% of 930 GiB".
progress() {
  cryptsetup luksDump --dump-json-metadata "$1" | python3 -I -c '
import json, sys
total = int(sys.argv[1])
now = [s for s in json.load(sys.stdin)["segments"].values() if not any(f.startswith("backup-") for f in s.get("flags", []))]
plain = sum(int(s["size"]) for s in now if s["type"] == "linear")
print(f"{100 * max(0, total - plain) // total}% of {total / 2**30:.0f} GiB")' "$(blockdev --getsize64 "$1")"
}

run_encryption() {
  load_state
  is_luks "$ROOT" || die "encrypt-disk has not been done yet (see: encrypt)"
  systemctl is-active -q "$UNIT" && { status; return; }
  reencrypting "$ROOT" || { say "Everything is encrypted. Next: finish"; return; }
  local passphrase
  read -rs -p "Passphrase: " passphrase </dev/tty; echo
  (umask 077; printf '%s' "$passphrase" >/run/encrypt-disk.key)
  unset passphrase
  if ! cryptsetup open --test-passphrase --key-file /run/encrypt-disk.key "$ROOT"; then rm -f /run/encrypt-disk.key; die "wrong passphrase"; fi
  systemctl reset-failed "$UNIT" 2>/dev/null || true
  # In a unit of its own, so that it goes on when you log out. The key is in memory
  # only, and gone when the unit stops.
  systemd-run -q --unit "$UNIT" --property=ExecStopPost="/bin/rm -f /run/encrypt-disk.key" \
    cryptsetup reencrypt --batch-mode --resume-only --key-file /run/encrypt-disk.key "$ROOT"
  say "Running. You can log out and use the server. See how far it is with: status"
}

status() {
  local root; root="$(find_root)"
  if ! is_luks "$root"; then
    if [[ -f "$STATE/disk" ]]; then say "Not encrypted yet. Prepared for: $(cat "$STATE/next" 2>/dev/null || echo nothing)"; else say "Not encrypted, and nothing prepared."; fi
  elif systemctl is-active -q "$UNIT"; then say "Encrypting: $(progress "$root")"
  elif reencrypting "$root"; then
    say "NOT FINISHED ($(progress "$root")), and not running. Start it again with: run"
    journalctl -u "$UNIT" -n 3 -o cat --no-pager 2>/dev/null || true
  elif [[ -f "$STATE/at-start" ]]; then say "/ is encrypted. Next: finish"
  else say "/ is encrypted, and all steps are done."; fi
  lsblk -o NAME,TYPE,FSTYPE,SIZE,MOUNTPOINTS "/dev/$(attr "$root" PKNAME)"
}

finish() {
  load_state
  is_luks "$ROOT" || die "the disk is not encrypted"
  if systemctl is-active -q "$UNIT" || reencrypting "$ROOT"; then die "the encryption is not finished (see: status)"; fi
  [[ "$(findmnt -nro SOURCE /)" == "/dev/mapper/$MAPPED" ]] || die "/ is not running from the encrypted disk"

  local swap partuuid
  # Swap partitions of this disk: a new random key at every start, so nothing in it lasts.
  for swap in $(lsblk -nrpo NAME,FSTYPE "/dev/$(attr "$ROOT" PKNAME)" | awk '$2 == "swap" { print $1 }'); do
    [[ "$(attr "$swap" TYPE)" == part ]] || continue
    grep -q "^$SWAP_MAPPED " /etc/crypttab && { note "there is a second swap partition, $swap: remove it from /etc/fstab yourself"; continue; }
    say "Encrypting swap ($swap)…"
    local uuid; uuid="$(attr "$swap" UUID)"; partuuid="$(attr "$swap" PARTUUID)"
    swapoff "$swap" 2>/dev/null || ! grep -q "^$swap " /proc/swaps || die "swap is in use and there is too little memory to turn it off"
    dd if=/dev/zero of="$swap" bs=4M status=none oflag=direct 2>/dev/null || true # until the end: what was swapped out is on it in plain form
    say "$SWAP_MAPPED PARTUUID=$partuuid /dev/urandom plain,swap,discard,cipher=aes-xts-plain64,size=512" >>/etc/crypttab
    sed -i -E "s#^(UUID=$uuid|PARTUUID=$partuuid|$swap)[[:space:]]#/dev/mapper/$SWAP_MAPPED #" /etc/fstab
    echo 'RESUME=none' >"$INITRAMFS/conf.d/resume"
  done
  systemctl daemon-reload
  if grep -q "^$SWAP_MAPPED " /etc/crypttab; then systemctl start "systemd-cryptsetup@$SWAP_MAPPED.service"; swapon -a; fi

  # From now on that SSH login can do one thing: ask for the passphrase.
  setup_ssh unlock
  rm -f "$INITRAMFS/hooks/encrypt-disk" "$INITRAMFS/scripts/init-premount/encrypt-disk"
  rebuild_initramfs
  local header; header="/root/disk-header-$(hostname -s)-$(date +%Y%m%d).img"
  [[ -e "$header" ]] || cryptsetup luksHeaderBackup "$ROOT" --header-backup-file "$header"
  rm -rf "$STATE/at-start" "$STATE/next"
  say ""
  say "Done. Copy $header to your own computer, then delete it here: with the"
  say "passphrase it can rescue the disk when the start of it is damaged."
  say "Last check:  sudo reboot    then:  ssh -p $PORT root@$(network_address)    and give the passphrase."
}

cancel() {
  load_state
  is_luks "$ROOT" && die "the disk is encrypted already"
  rm -f "$INITRAMFS/hooks/encrypt-disk" "$INITRAMFS/scripts/init-premount/encrypt-disk" "$INITRAMFS/conf.d/unlock-over-ssh"
  sed -i "/^$MAPPED /d" /etc/crypttab
  rebuild_initramfs
  # What shrink-disk and boot did stays: it works, and "prepare" goes on from there.
  if [[ "$(blockdev --getsz "$ROOT")" != "$ROOT_SECTORS" ]]; then rm -rf "$STATE"; fi
  say "Cancelled. The next start is an ordinary one."
}

[[ ${EUID} == 0 ]] || die "run this with sudo"
case "${1:-}" in
  check) check ;;
  backup) backup "${2:-}" "${3:-}" ;;
  prepare) prepare ;;
  boot) boot ;;
  encrypt) encrypt ;;
  run) run_encryption ;;
  status) status ;;
  finish) finish ;;
  cancel) cancel ;;
  *) usage; exit 2 ;;
esac
