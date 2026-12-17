param(
  [switch]$ListCalendars,
  [string]$StartIso = '',
  [string]$EndIso = '',
  [string]$StoreName = '',
  [string]$FolderName = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Emit-Json($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
}

try {
  $outlook = $null
  if (-not (Test-Path 'Registry::HKEY_CLASSES_ROOT\Outlook.Application')) {
    Emit-Json @{ ok = $false; error = 'Classic Microsoft Outlook is not installed on this PC. Use Microsoft 365 OAuth or an ICS URL instead.' }
    exit 0
  }
  try {
    # Attach only to a running Classic Outlook instance so COM never hangs on a hidden profile setup dialog
    $outlook = [Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
  } catch {
    Emit-Json @{ ok = $false; error = 'Classic Microsoft Outlook is not running. Open Classic Outlook first, or use Microsoft 365 OAuth / ICS URL instead.' }
    exit 0
  }

  $ns = $outlook.GetNamespace('MAPI')

  if ($ListCalendars) {
    $cals = @()
    foreach ($store in $ns.Stores) {
      try {
        $calFolder = $store.GetDefaultFolder(9) # olFolderCalendar = 9
        if ($calFolder) {
          $cals += @{
            id = "$($store.DisplayName)|$($calFolder.Name)"
            storeName = [string]$store.DisplayName
            name = "$($store.DisplayName) — $($calFolder.Name)"
            primary = ($cals.Count -eq 0)
          }
          foreach ($sub in $calFolder.Folders) {
            if ($sub.DefaultItemType -eq 1) { # olAppointmentItem = 1
              $cals += @{
                id = "$($store.DisplayName)|$($sub.Name)"
                storeName = [string]$store.DisplayName
                name = "$($store.DisplayName) — $($sub.Name)"
                primary = $false
              }
            }
          }
        }
      } catch {}
    }
    Emit-Json @{ ok = $true; calendars = $cals }
    exit 0
  }

  $startDt = if ($StartIso) { [DateTime]::Parse($StartIso).ToLocalTime() } else { (Get-Date).AddHours(-2) }
  $endDt = if ($EndIso) { [DateTime]::Parse($EndIso).ToLocalTime() } else { (Get-Date).AddDays(7) }

  $targetFolders = @()
  foreach ($store in $ns.Stores) {
    if ($StoreName -and $store.DisplayName -ne $StoreName) { continue }
    try {
      $rootCal = $store.GetDefaultFolder(9)
      if (-not $FolderName -or $rootCal.Name -eq $FolderName) {
        $targetFolders += @{ store = [string]$store.DisplayName; folder = $rootCal }
      }
      if ($FolderName -and $rootCal.Name -ne $FolderName) {
        foreach ($sub in $rootCal.Folders) {
          if ($sub.Name -eq $FolderName -and $sub.DefaultItemType -eq 1) {
            $targetFolders += @{ store = [string]$store.DisplayName; folder = $sub }
          }
        }
      }
    } catch {}
  }

  $events = @()
  $filter = "[Start] <= '$($endDt.ToString('g'))' AND [End] >= '$($startDt.ToString('g'))'"

  foreach ($tf in $targetFolders) {
    try {
      $items = $tf.folder.Items
      $items.Sort('[Start]')
      $items.IncludeRecurrences = $true
      $restricted = $items.Restrict($filter)
      $count = 0
      foreach ($it in $restricted) {
        if ($count++ -gt 300) { break }
        try {
          if ($it.MeetingStatus -eq 5 -or $it.MeetingStatus -eq 7) { continue } # canceled
          $st = ([DateTime]$it.Start).ToUniversalTime()
          $en = ([DateTime]$it.End).ToUniversalTime()
          $atts = @()
          try {
            foreach ($rec in $it.Recipients) {
              if ($rec.MeetingResponseStatus -eq 4) { continue } # olResponseDeclined
              $rName = [string]$rec.Name
              if ($rName) { $atts += @{ name = $rName; email = '' } }
            }
          } catch {}
          $body = ''
          try { $body = [string]$it.Body; if ($body.Length -gt 2000) { $body = $body.Substring(0, 2000) } } catch {}
          $events += @{
            uid = [string]$it.GlobalAppointmentID
            title = [string]$it.Subject
            startMs = [int64]([DateTimeOffset]$st).ToUnixTimeMilliseconds()
            endMs = [int64]([DateTimeOffset]$en).ToUnixTimeMilliseconds()
            allDay = [bool]$it.AllDayEvent
            location = [string]$it.Location
            description = $body
            calendarName = "$($tf.store) — $($tf.folder.Name)"
            attendees = $atts
          }
        } catch {}
      }
    } catch {}
  }

  Emit-Json @{ ok = $true; events = $events }
} catch {
  Emit-Json @{ ok = $false; error = $_.Exception.Message }
}
