# 智联手机店进销存管理系统
Windows Electron desktop application.

## Release
Push a version tag such as `v1.0.2` or run the GitHub Actions workflow manually. The workflow builds the Windows NSIS installer and publishes the assets to GitHub Releases.

The app uses electron-updater and checks GitHub Releases on startup. Updates require a packaged installer build and a published release containing `latest.yml`, the installer and blockmap files.
