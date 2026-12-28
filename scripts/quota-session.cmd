@echo off
rem Starts the Python program this file is named after: the one beside it in the unpacked archive,
rem or once installed the one of the version that the file "current" beside it names.
setlocal
set "KIT_TREE=%~dp0."
if not exist "%~dp0current" goto find
set /p KIT_VERSION=<"%~dp0current"
set "KIT_TREE=%~dp0%KIT_VERSION%"
:find
set "KIT_PROGRAM=%KIT_TREE%\%~n0"
if exist "%KIT_TREE%\bin\%~n0" set "KIT_PROGRAM=%KIT_TREE%\bin\%~n0"
rem A python that only opens the Microsoft Store fails this, as one older than 3.9 does.
for %%P in ("py -3" "python" "python3") do (
  %%~P -c "import sys; sys.exit(sys.version_info < (3, 9))" >nul 2>nul && set "KIT_PYTHON=%%~P" && goto run
)
echo %~n0 needs Python 3.9 or newer: https://www.python.org/downloads/windows/ >&2
exit /b 3
:run
rem The goto that fails ends this file, so Ctrl+C asks no "Terminate batch job (Y/N)?".
endlocal & goto :ended 2>nul || %KIT_PYTHON% "%KIT_PROGRAM%" %*
