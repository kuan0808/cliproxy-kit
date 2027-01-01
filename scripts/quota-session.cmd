@echo off
rem Starts the Python program this file is named after: the one beside it in the unpacked archive,
rem or once installed the one of the version that the file "current" beside it names.
setlocal
set "KIT_TREE=%~dp0."
if not exist "%~dp0current" goto find
set /p KIT_VERSION=<"%~dp0current"
set "KIT_TREE=%~dp0%KIT_VERSION%"
:find
set "KIT_PROGRAM=%KIT_TREE%\setup"
if /i "%~n0"=="quota-session" set "KIT_PROGRAM=%KIT_TREE%\bin\quota-session"
rem From PATH alone, by its whole path: cmd would first run a python.exe of the folder it is in.
rem A python that only opens the Microsoft Store fails the check, as one older than 3.9 does.
for %%N in (py python python3) do for /f "delims=" %%P in ('%SystemRoot%\System32\where.exe $PATH:%%N 2^>nul') do (
  set KIT_PYTHON="%%P"
  if "%%N"=="py" set KIT_PYTHON="%%P" -3
  call %%KIT_PYTHON%% -c "import sys; sys.exit(sys.version_info < (3, 9))" >nul 2>nul && goto run
)
echo %~n0 needs Python 3.9 or newer: https://www.python.org/downloads/windows/ >&2
exit /b 3
:run
rem The goto that fails ends this file, so Ctrl+C asks no "Terminate batch job (Y/N)?".
endlocal & goto :ended 2>nul || %KIT_PYTHON% "%KIT_PROGRAM%" %*
