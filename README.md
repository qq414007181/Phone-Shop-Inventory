# 智联手机店进销存管理系统
Windows Electron desktop application.

## Release
Bump `version` in `package.json` (and regenerate `package-lock.json`), then push to `main`. Changes to `package.json`, `main.js`, `preload.js`, `index.html` or the release workflow trigger GitHub Actions, which syntax-checks the code, builds the Windows NSIS installer, creates the matching `v<version>` tag and publishes the installer, blockmap and `latest.yml` to GitHub Releases. The workflow can also be run manually.

A version that is already published cannot be overwritten: the workflow refuses to run until the version is bumped. Manual runs may only complete an incomplete release.

The app uses electron-updater and checks GitHub Releases on startup. Updates require a packaged installer build and a published release containing `latest.yml`, the installer and blockmap files.

## First run
A fresh install has no preset account or demo data. The first launch asks you to create the administrator account and password (at least 8 characters). Installs upgraded from older versions keep their existing accounts and data; passwords are migrated to salted hashes, and an administrator still using the old initial password is asked to change it at next login.
