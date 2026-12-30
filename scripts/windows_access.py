"""Who a file or folder on Windows lets in, as Windows itself reads its access list, for the tests."""
import os
import subprocess

POWERSHELL = os.path.join(os.environ.get('SYSTEMROOT', ''), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
ASK = r'''
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.SecurityIdentifier]
[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($path in ($env:ASKED -split '\n')) {
  $item = if ([IO.Directory]::Exists($path)) { [IO.DirectoryInfo]$path } else { [IO.FileInfo]$path }
  $list = $item.GetAccessControl()
  'Owner ' + $list.GetOwner($sid).Value
  foreach ($rule in $list.GetAccessRules($true, $true, $sid)) {
    $rule.AccessControlType, $rule.IdentityReference.Value -join ' '
  }
}
'''
SYSTEM, ADMINISTRATORS = 'S-1-5-18', 'S-1-5-32-544'
THE_OWNER = ('S-1-3-4', 'S-1-3-0')  # OWNER RIGHTS, and CREATOR OWNER on a folder


def outsiders(paths, *, allow_admins=True):
    """The user's SID and the grants outside the expected Windows accounts for each path."""
    allowed = {SYSTEM, ADMINISTRATORS} if allow_admins else {SYSTEM}
    env = {k: v for k, v in os.environ.items() if k.upper() != 'PSMODULEPATH'}
    said = subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', ASK], check=True, capture_output=True,
                          env={**env, 'ASKED': '\n'.join(paths)}, text=True, timeout=120, stdin=subprocess.DEVNULL).stdout.split('\n')
    user, found, owner = said[0].strip(), [], None
    allowed.add(user)
    for line in filter(None, map(str.strip, said[1:])):
        kind, who = line.split()
        if kind == 'Owner':
            owner = who
            found.append(set())
        elif kind == 'Allow' and (owner if who in THE_OWNER else who) not in allowed:
            found[-1].add(who)
    assert len(found) == len(paths), (paths, said)
    return user, dict(zip(paths, found))
