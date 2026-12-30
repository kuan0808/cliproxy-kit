/** The transcript fields shared by the shell, the byte reader and Windows PowerShell. */
export const TITLE_FIELD = '"(customTitle|aiTitle)":"([^"\\\\]|\\\\.)*"'

/**
 * Claude Code before 2.1.326 has no byte ranges. Ask Windows PowerShell for the
 * same bounded records as sh, including in a checkout without Git for Windows.
 * Quote the path as URI data so even PowerShell's curly quotes cannot end a literal.
 */
export function windowsTranscript(systemRoot: string, path: string, request: boolean): string[] {
  const file = encodeURIComponent(path).replaceAll("'", '%27')
  const read = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $path = [Uri]::UnescapeDataString('${file}')
    $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite, Delete')
    try {
      $reader = [IO.BinaryReader]::new($stream)
      $stream.Position = [Math]::Max([long]0, $stream.Length - 8MB)
      $tail = [Text.Encoding]::UTF8.GetString($reader.ReadBytes(8MB))
      foreach ($field in [regex]::Matches($tail, '${TITLE_FIELD}')) { $field.Value }
      if (${request ? '$true' : '$false'}) {
        $stream.Position = 0
        $head = [Text.Encoding]::UTF8.GetString($reader.ReadBytes(64MB))
        $left = 4MB
        foreach ($line in $head.Split([char]10)) {
          if (!$line.Contains('"type":"user"')) { continue }
          $bytes = [Text.Encoding]::UTF8.GetByteCount($line)
          if ($bytes -ge 4MB) { continue }
          $left -= $bytes + 1
          if ($left -lt 0) { break }
          $line.TrimEnd([char]13)
        }
      }
    } finally {
      $stream.Dispose()
    }`
  return [`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, '-NoProfile', '-NonInteractive', '-Command', read]
}
