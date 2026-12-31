(function () {
  'use strict';
  const config = {
  "version": {
    "semver": "0.7.1232",
    "variant": "cloud-beta"
  },
  "cloudPublicUrl": "https://cam-nagara.github.io/MeldexCloud/",
  "cloudBackupUrl": "",
  "betaFeedback": {
    "googleWebAppUrl": "https://script.google.com/macros/s/AKfycbwwt2QNHhABaxGOki7Gpw-Hm6Lnlqnc0uA1LwKncNrNilptWwj6U5-xQeWJj5cZQrzyRw/exec",
    "feedbackFormUrl": ""
  },
  "debuggerReporting": {
    "baseUrl": "https://debugger-api-staging.dlc-cherry.workers.dev",
    "projectSlug": "meldex"
  },
  "updateCheck": {
    "url": "",
    "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1221"
  },
  "desktop": {
    "currentVersion": "0.7.1232",
    "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1232/Meldex-v0.7.1232.zip",
    "releasesUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1232",
    "versions": [
      {
        "version": "0.7.1232",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1232",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1232/Meldex-v0.7.1232.zip",
        "assetName": "Meldex-v0.7.1232.zip",
        "publishedAt": "2026-12-31"
      },
      {
        "version": "0.7.1231",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1231",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1231/Meldex-v0.7.1231.zip",
        "assetName": "Meldex-v0.7.1231.zip",
        "publishedAt": "2026-12-31"
      },
      {
        "version": "0.7.1227",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1227",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1227/Meldex-v0.7.1227.zip",
        "assetName": "Meldex-v0.7.1227.zip",
        "publishedAt": "2026-12-27"
      },
      {
        "publishedAt": "2026-12-23",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1221",
        "assetName": "Meldex-v0.7.1221.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1221/Meldex-v0.7.1221.zip",
        "version": "0.7.1221"
      },
      {
        "publishedAt": "2026-12-23",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.1220",
        "assetName": "Meldex-v0.7.1220.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.1220/Meldex-v0.7.1220.zip",
        "version": "0.7.1220"
      },
      {
        "publishedAt": "2026-10-08",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.373",
        "assetName": "Meldex-v0.7.373.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.373/Meldex-v0.7.373.zip",
        "version": "0.7.373"
      },
      {
        "publishedAt": "2026-09-05",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.366",
        "assetName": "Meldex-v0.7.366.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.366/Meldex-v0.7.366.zip",
        "version": "0.7.366"
      },
      {
        "publishedAt": "2026-09-01",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.365",
        "assetName": "Meldex-v0.7.365.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.365/Meldex-v0.7.365.zip",
        "version": "0.7.365"
      },
      {
        "publishedAt": "2026-08-23",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.355",
        "assetName": "Meldex-v0.7.355.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.355/Meldex-v0.7.355.zip",
        "version": "0.7.355"
      },
      {
        "publishedAt": "2026-08-10",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.182",
        "assetName": "Meldex-v0.7.182.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.182/Meldex-v0.7.182.zip",
        "version": "0.7.182"
      },
      {
        "publishedAt": "2026-08-07",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.167",
        "assetName": "Meldex-v0.7.167.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.167/Meldex-v0.7.167.zip",
        "version": "0.7.167"
      },
      {
        "publishedAt": "2026-08-07",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.166",
        "assetName": "Meldex-v0.7.166.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.166/Meldex-v0.7.166.zip",
        "version": "0.7.166"
      },
      {
        "publishedAt": "2026-08-07",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.165",
        "assetName": "Meldex-v0.7.165.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.165/Meldex-v0.7.165.zip",
        "version": "0.7.165"
      },
      {
        "publishedAt": "2026-07-31",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.081",
        "assetName": "Meldex-v0.7.081.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.081/Meldex-v0.7.081.zip",
        "version": "0.7.081"
      },
      {
        "publishedAt": "2026-07-28",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.072",
        "assetName": "Meldex-v0.7.072.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.072/Meldex-v0.7.072.zip",
        "version": "0.7.072"
      },
      {
        "publishedAt": "2026-07-27",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.071",
        "assetName": "Meldex-v0.7.071.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.071/Meldex-v0.7.071.zip",
        "version": "0.7.071"
      },
      {
        "publishedAt": "2026-07-23",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.7.041",
        "assetName": "Meldex-v0.7.041.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.041/Meldex-v0.7.041.zip",
        "version": "0.7.041"
      },
      {
        "publishedAt": "2026-07-14",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.6.185",
        "assetName": "Meldex-v0.6.185.zip",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.6.185/Meldex-v0.6.185.zip",
        "version": "0.6.185"
      },
      {
        "version": "0.6.152",
        "notesUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.6.152",
        "pageUrl": "https://github.com/cam-nagara/MeldexCloud/releases/tag/v0.6.152",
        "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.6.152/Meldex-v0.6.152.zip",
        "publishedAt": "2026-06-29T13:51:38Z",
        "assetName": "Windows騾包ｽｨZIP",
        "sha256": "6dbd5c83188af32fd96494d96cbb03a32c52d6bf3421b90e31f63d6833a3983c"
      }
    ]
  },
  "standaloneApps": {
    "viewer": {
      "cloudUrl": "apps/viewer/",
      "windowsAsset": "MeldexViewer.zip",
      "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.373/MeldexViewer.zip"
    },
    "quick-memo": {
      "cloudUrl": "apps/quick-memo/",
      "windowsAsset": "MeldexQuickMemo.zip",
      "downloadUrl": "https://github.com/cam-nagara/MeldexCloud/releases/download/v0.7.373/MeldexQuickMemo.zip"
    }
  },
  "dropbox": {
    "developerAppKey": "ovxy3vacegzu7nu",
    "sessionBrokerApiPath": "",
    "sessionBrokerUrl": ""
  }
};
  window.MeldexCloudRuntimeConfig = Object.freeze({
    version: Object.freeze({
      semver: String(config.version?.semver || ''),
      variant: String(config.version?.variant || 'cloud-beta'),
    }),
    cloudPublicUrl: String(config.cloudPublicUrl || ''),
    cloudBackupUrl: String(config.cloudBackupUrl || ''),
    betaFeedback: Object.freeze({
      googleWebAppUrl: String(config.betaFeedback?.googleWebAppUrl || ''),
      feedbackFormUrl: String(config.betaFeedback?.feedbackFormUrl || ''),
    }),
    debuggerReporting: Object.freeze({
      baseUrl: String(config.debuggerReporting?.baseUrl || ''),
      projectSlug: String(config.debuggerReporting?.projectSlug || ''),
    }),
    updateCheck: Object.freeze({
      url: String(config.updateCheck?.url || ''),
      pageUrl: String(config.updateCheck?.pageUrl || ''),
    }),
    desktop: Object.freeze({
      currentVersion: String(config.desktop?.currentVersion || ''),
      downloadUrl: String(config.desktop?.downloadUrl || ''),
      releasesUrl: String(config.desktop?.releasesUrl || ''),
      versions: Object.freeze(Array.isArray(config.desktop?.versions) ? config.desktop.versions : []),
    }),
    standaloneApps: Object.freeze(Object.fromEntries(
      Object.entries(config.standaloneApps || {}).map(([appId, app]) => [appId, Object.freeze({
        cloudUrl: String(app?.cloudUrl || ''),
        windowsAsset: String(app?.windowsAsset || ''),
        downloadUrl: String(app?.downloadUrl || ''),
      })])
    )),
    dropbox: Object.freeze({
      developerAppKey: String(config.dropbox?.developerAppKey || ''),
      sessionBrokerApiPath: String(config.dropbox?.sessionBrokerApiPath || ''),
      sessionBrokerUrl: String(config.dropbox?.sessionBrokerUrl || ''),
    }),
  });
})();
