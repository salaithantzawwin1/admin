#!/usr/bin/env bash
# =============================================================
# enable-wol.sh - arm Wake-on-LAN on this host and keep it armed across boots.
#
# Why: 192.168.100.117 keeps turning up dead in the morning and needs a finger on
# the power button. If the NIC answers magic packets - including the "machine is
# off" case (S5) - the desk PC (tools/wake-ams.ps1, task "AMS AutoWake") can
# bring it back by itself.
#
#     /sys/class/net/enp2s0/device/power/wakeup  ->  disabled   (today)
#
# Run, as root:
#     sudo bash /opt/admin/scripts/server/enable-wol.sh --apply
#
# Without --apply it only reports (no root needed).
#
# How the setting is made permanent: not by editing netplan (that file is 0600
# root, and YAML surgery is a great way to lose the network) but with a systemd
# .link file, which systemd-networkd/udev read for every device:
#
#     /etc/systemd/network/10-wol.link
#         [Match]
#         OriginalName=enp2s0
#         [Link]
#         WakeOnLan=magic
#
# --apply also arms it immediately with ethtool (no reboot, no link bounce, so
# the SSH session is safe). The .link takes over at the next boot.
#
# Still needs one BIOS setting or WoL from S5 cannot work at all:
#     Advanced -> APM Configuration -> Power On By PCI-E = Enabled, ErP Ready = Disabled
# =============================================================
set -uo pipefail

IFACE="${IFACE:-enp2s0}"
LINK_DIR="${LINK_DIR:-/etc/systemd/network}"
LINK_FILE="$LINK_DIR/10-wol.link"
WAKE_SYSFS="/sys/class/net/$IFACE/device/power/wakeup"

APPLY=0
SIMULATE=0
for arg in "$@"; do
  case "$arg" in
    --apply)    APPLY=1 ;;
    --simulate) SIMULATE=1 ;;
    -h|--help)  sed -n '2,30p' "$0"; exit 0 ;;
  esac
done

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32mOK\033[0m   %s\n' "$*"; }
warn() { printf '  \033[33mWARN\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$*"; }

if [ ! -d "/sys/class/net/$IFACE" ]; then
  bad "interface $IFACE does not exist here:"; ip -br l | sed 's/^/       /'; exit 1
fi

say "== Wake-on-LAN for $IFACE on $(hostname) =="
say "MAC: $(cat /sys/class/net/$IFACE/address)"

cur="unknown"
[ -r "$WAKE_SYSFS" ] && cur=$(cat "$WAKE_SYSFS")
say "kernel wakeup flag: $cur"
if command -v ethtool >/dev/null 2>&1; then
  ethtool "$IFACE" 2>/dev/null | sed -n '/Supports Wake-on/p;/^[[:space:]]*Wake-on/p' | sed 's/^/  /' \
    || say "  (ethtool needs root to read the flags)"
else
  warn "ethtool is not installed: apt install ethtool"
fi

if [ "$cur" = "enabled" ]; then ok "already armed"; else warn "not armed yet"; fi
say ""

if [ "$APPLY" -eq 0 ] && [ "$SIMULATE" -eq 0 ]; then
  say "dry run - nothing changed. Apply with:"
  say "    sudo bash $0 --apply"
  exit 0
fi

if [ "$APPLY" -eq 0 ]; then
  # rehearse: write the .link into LINK_DIR (point it at /tmp to test safely)
  say "simulating: writing $LINK_FILE"
  [ -d "$LINK_DIR" ] || mkdir -p "$LINK_DIR" 2>/dev/null || { bad "cannot create $LINK_DIR"; exit 1; }
else
  [ "$(id -u)" -eq 0 ] || { bad "--apply needs root: sudo bash $0 --apply"; exit 1; }
fi

# ---- the persistent .link file (idempotent) ---------------------------------
stamp=$(date +%Y%m%d-%H%M%S)
if [ -f "$LINK_FILE" ] && grep -qs 'WakeOnLan=magic' "$LINK_FILE"; then
  ok "$LINK_FILE already asks for WakeOnLan=magic"
else
  [ -f "$LINK_FILE" ] && cp -a "$LINK_FILE" "$LINK_FILE.bak-$stamp" && say "backed up to $LINK_FILE.bak-$stamp"
  mkdir -p "$LINK_DIR"
  cat > "$LINK_FILE" <<EOF
# Managed by scripts/server/enable-wol.sh - keep the NIC answering magic
# packets, including while the machine is off (S5).
[Match]
OriginalName=$IFACE
[Link]
WakeOnLan=magic
EOF
  ok "wrote $LINK_FILE"
fi
say "---- $LINK_FILE ----"; sed 's/^/  /' "$LINK_FILE"

if [ "$APPLY" -eq 0 ]; then
  say ""
  ok "simulation only - the system was not touched"
  exit 0
fi

# ---- arm it right now (no reboot, no link bounce) ---------------------------
say ""
if command -v ethtool >/dev/null 2>&1; then
  ethtool -s "$IFACE" wol g && ok "ethtool -s $IFACE wol g"
  # ethtool's own view of the flag
  ethtool "$IFACE" 2>/dev/null | sed -n '/^[[:space:]]*Wake-on/p' | sed 's/^/  /'
fi

# new .link files are picked up for the next activation; reload udev so a fresh
# interface (or the next boot) uses it. Do NOT bounce the link: that is how you
# lose the SSH session you are working in.
systemctl restart systemd-udevd >/dev/null 2>&1 && ok "systemd-udevd reloaded the .link"

sleep 1
after="unknown"
[ -r "$WAKE_SYSFS" ] && after=$(cat "$WAKE_SYSFS")
say ""
say "kernel wakeup flag now: $after"
if [ "$after" = "enabled" ]; then
  ok "WoL is armed now and will come back armed after a reboot"
  say ""
  say "Last piece is BIOS (Advanced -> APM Configuration):"
  say "    Power On By PCI-E = Enabled      ErP Ready = Disabled"
  say "Then test from the desk PC:  powershell -File tools/wake-ams.ps1 -Force"
  exit 0
else
  bad "kernel still says '$after'"
  say "  BIOS ErP/deep-sleep can cut the NIC's standby power; set ErP Ready = Disabled,"
  say "  Power On By PCI-E = Enabled, then run this again."
  exit 2
fi
