@echo off
setlocal
set "MYCMUX_RELOAD_PYTHON=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if exist "%MYCMUX_RELOAD_PYTHON%" (
    "%MYCMUX_RELOAD_PYTHON%" "%~dp0mycmux_agent_cli.py" reload-ui %*
) else (
    py -3 "%~dp0mycmux_agent_cli.py" reload-ui %*
)
set "MYCMUX_RELOAD_STATUS=%errorlevel%"
if not "%MYCMUX_RELOAD_STATUS%"=="0" pause
exit /b %MYCMUX_RELOAD_STATUS%
