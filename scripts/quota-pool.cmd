@echo off
rem quota-pool from PowerShell and cmd: runs the script quota-pool beside it in the bash of Git for
rem Windows, the one Claude Code uses. In Git Bash the script runs by itself.
setlocal
set "KIT_BASH=%CLAUDE_CODE_GIT_BASH_PATH%"
if defined KIT_BASH if exist "%KIT_BASH%" goto run
set "KIT_BASH="
rem git is in Git\cmd, or in Git\mingw64\bin from inside Git Bash; from PATH alone, never from the
rem folder this runs in. The bash in System32 is WSL's.
for /f "delims=" %%G in ('%SystemRoot%\System32\where.exe $PATH:git 2^>nul') do (
  if not defined KIT_BASH if exist "%%~dpG..\bin\bash.exe" set "KIT_BASH=%%~dpG..\bin\bash.exe"
  if not defined KIT_BASH if exist "%%~dpG..\..\bin\bash.exe" set "KIT_BASH=%%~dpG..\..\bin\bash.exe"
)
if not defined KIT_BASH if exist "%ProgramFiles%\Git\bin\bash.exe" set "KIT_BASH=%ProgramFiles%\Git\bin\bash.exe"
if not defined KIT_BASH if exist "%LocalAppData%\Programs\Git\bin\bash.exe" set "KIT_BASH=%LocalAppData%\Programs\Git\bin\bash.exe"
if defined KIT_BASH goto run
echo {"error": "quota-pool needs the bash of Git for Windows", "code": "NO_GIT_BASH", "help": "install https://git-scm.com/downloads/win"}
exit /b 3
:run
rem The goto that fails ends this file, so Ctrl+C asks no "Terminate batch job (Y/N)?".
endlocal & goto :ended 2>nul || "%KIT_BASH%" "%~dp0%~n0" %*
