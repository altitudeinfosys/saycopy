# SayCopy

SayCopy is a privacy-conscious mobile app for recording, transcribing, translating, organizing, and copying spoken text on iOS and Android. It is built with Expo and React Native and uses a user-supplied OpenRouter API key.

[Website](https://saycopy.app) · [Setup guide](https://saycopy.app/setup) · [Support](https://saycopy.app/support) · [Security policy](SECURITY.md)

![SayCopy record screen](docs/app-store/screenshots/iphone-6.9-inch/01-record.png)

## What it does

- Records audio with explicit start, pause, resume, cancel, and finish controls.
- Transcribes recordings through OpenRouter-compatible models.
- Translates transcripts into a selected target language.
- Stores history, tags, and preferences locally with SQLite.
- Stores the user's OpenRouter token with Expo SecureStore.
- Copies results to the system clipboard without embedding a shared service credential.

## Privacy model

SayCopy does not ship with a shared OpenRouter key. Users provide their own key, which is stored in the platform secure store. Audio is sent to OpenRouter only when a user starts a transcription or translation flow. Recording files are deleted after a successful transcription on a best-effort basis. A recording is held in the app's private cache while it is being sent, and one that could not be transcribed or was interrupted is kept there, one at a time, until it is transcribed or discarded, or for at most 24 hours. Saved text remains in the local application database.

Review the public [privacy page](https://saycopy.app/privacy) and the source before using the app with sensitive material. Never include real API keys, recordings, transcripts, or personal data in issues or pull requests.

## Development

### Requirements

- Node.js 20.19.4 or a compatible newer release
- npm 10
- Xcode and an iOS Simulator for iOS development
- Android Studio and an Android Virtual Device for Android development
- Expo tooling invoked through the project scripts

### Get started

```sh
git clone https://github.com/altitudeinfosys/saycopy.git
cd saycopy
npm ci
npm run ios
```

The GitHub repository is expected to be renamed to `altitudeinfosys/saycopy` before it becomes public. Until that rename is complete, use the current private remote supplied by the maintainer.

### Quality checks

```sh
npm test
npm run typecheck
npm run lint
npm run doctor
node --check website/api/contact.js
```

CI runs the same checks for pull requests and pushes to `main`.

## Version date

Settings shows a version date read from `expo.extra.versionDate` in `app.json`. It is the UTC date the release candidate was prepared, not a store release date, and it is checked in so the iOS and Android builds of one commit always agree.

For every new release candidate, before building:

1. Set `versionDate.date` to that day's UTC date (`YYYY-MM-DD`), even if the version is unchanged.
2. If `expo.version` changes, set `versionDate.version` to match. A test fails when they differ.
3. Build both platforms from the same commit. EAS assigns the build numbers.

## Project structure

- `src/` — application, domain, provider, storage, and UI code
- `website/` — the static website and Vercel contact function
- `assets/` — application artwork
- `docs/` — product, release, testing, and project records
- `.github/` — CI, Dependabot, and contribution templates

Some stable Expo, EAS, and iOS bundle identifiers retain the project's earlier internal name. Changing an identifier used by an already-released app can break updates, so the iOS identifier is not a repository-renaming target. The permanent Android application ID is `com.altitudeinfosys.saycopy`, confirmed before the first Google Play upload.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) before opening a pull request. Report suspected vulnerabilities privately according to [SECURITY.md](SECURITY.md).

## License and trademarks

Source code is licensed under the [Apache License 2.0](LICENSE).

The SayCopy name, logos, icons, screenshots, and other brand assets are not licensed under Apache-2.0. See [TRADEMARKS.md](TRADEMARKS.md) and [NOTICE](NOTICE) before distributing a fork or using SayCopy branding.
