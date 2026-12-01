<#
  wake-ams.ps1 - keep the AMS server (192.168.100.117) reachable from the desk.

  The server is a desktop board (ASUS PRIME H610M-CS D4) that lost mains power
  twice on 2026-12-01 (02:20 and 07:31 UTC: no shutdown log, no crash dump) and
  stayed off until someone pressed its power button, because the BIOS is set to
  "Restore AC Power Loss = Power Off".

  This script is the cheap half of the fix: from the desk PC it notices the
  server is gone and sends a Wake-on-LAN magic packet, so nobody has to walk to
  the machine. It needs two things on the server (one-time, both with sudo):

    sudo ethtool -s enp2s0 wol g
    # persist: /etc/netplan/00-installer-config.yaml, under enp2s0:
    #   wakeonlan: true        then: sudo netplan apply
    # and in the BIOS (Advanced -> APM Configuration):
    #   Restore AC Power Loss = Power On
    #   Power On By PCI-E     = Enabled
    #   ErP Ready             = Disabled   (else the NIC is dead in S5)

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File wake-ams.ps1 -Check
        ping once; if it answers, exit 0. If not, ping again after 20 s, then
        send the magic packet (what the scheduled task runs every 5 minutes).
    powershell ... -File wake-ams.ps1 -Force     send the packet without checking
    powershell ... -File wake-ams.ps1 -Status    reachability + last wake lines

  Install as a task (once, no admin needed):
    schtasks /Create /F /SC MINUTE /MO 5 /TN "AMS AutoWake" /TR "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\NewAdmin\tools\wake-ams.ps1 -Check"
#>
param(
  [switch]$Check,
  [switch]$Force,
  [switch]$Status,
  [string]$Target = '192.168.100.117',
  [string]$Mac    = 'B0-82-E2-07-45-FD'
)

$ErrorActionPreference = 'SilentlyContinue'
$logDir = Join-Path $env:LOCALAPPDATA 'AMSwake'
$log    = Join-Path $logDir 'wake.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Say($msg) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $log -Value $line
  Write-Output $line
}

function Test-Server { Test-Connection -ComputerName $Target -Count 1 -Quiet -ErrorAction SilentlyContinue }

function Send-MagicPacket {
  $macBytes = ($Mac -replace '[-:]', '') -split '(..)' | Where-Object { $_ } | ForEach-Object { [byte]('0x' + $_) }
  if ($macBytes.Count -ne 6) { Say "bad MAC: $Mac"; return $false }
  $packet = [byte[]]((1..6 | ForEach-Object { 0xFF }) + ($macBytes * 16))
  $sent = 0
  foreach ($dest in @("$Target", '192.168.100.255', '255.255.255.255')) {
    try {
      $udp = New-Object System.Net.Sockets.UdpClient
      $udp.EnableBroadcast = $true
      $null = $udp.Send($packet, $packet.Length, $dest, 9)
      $udp.Close()
      $sent++
    } catch { }
  }
  Say ("magic packet for {0} sent to {1} destination(s)" -f $Mac, $sent)
  return ($sent -gt 0)
}

if ($Status) {
  $up = Test-Server
  Say ("status: {0} is {1}" -f $Target, $(if ($up) { 'UP' } else { 'DOWN' }))
  if (Test-Path $log) { Get-Content $log -Tail 5 }
  exit 0
}

if ($Force) {
  Send-MagicPacket | Out-Null
  exit 0
}

# default (-Check): the scheduled-task path
if (Test-Server) { exit 0 }           # healthy: say nothing, keep the log quiet
Start-Sleep -Seconds 20               # one missed ping might just be a busy box
if (Test-Server) { exit 0 }

Say ("{0} did not answer twice - waking it" -f $Target)
Send-MagicPacket | Out-Null
Start-Sleep -Seconds 45
if (Test-Server) { Say 'server is back'; exit 0 }
Say 'server still down after the magic packet - power/BIOS, not the network'
exit 1
