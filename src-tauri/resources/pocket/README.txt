This folder is filled by scripts/fetch_pocket_bundle.py (server/, bridge/, python/ on Windows, python-arm64/ and python-x64/ on a Mac, BUNDLE.json).
Only this file is tracked, so that the Tauri resource glob always matches something.
A build without the fetched files still works: the settings tab then says the
phone server is not part of this build.
