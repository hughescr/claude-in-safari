# App Store Connect metadata sync

`scripts/asc-sync.mjs` keeps all text metadata source-controlled and pushes it
to App Store Connect via the [ASC REST API](https://developer.apple.com/documentation/appstoreconnectapi).
It uses [`@expo/apple-utils`](https://github.com/expo/expo/tree/main/packages/%40expo/apple-utils)
(the same library that powers `eas submit`).

`appstore/metadata.ts` is the single typed source of truth. The companion human
copy document is [`docs/APP_STORE.md`](../docs/APP_STORE.md) (screenshots, app
preview video spec, full review notes). The two should stay consistent; the
prose pushed to ASC lives in `metadata.ts`.

> **Platform:** this is a macOS app. The sync script queries the editable
> version with `platform: 'MAC_OS'`. The upstream pocket-jesus model used `IOS`
> — this is the one runtime difference for a Mac App Store title.

> **Self-contained `appstore/`:** unlike the pocket-jesus source model, this
> directory does NOT import from `src/i18n`. The in-app locale type is defined
> inline in `metadata.ts` so `appstore/` can be lifted into its own shared repo
> later. See the top-of-file comment in `metadata.ts`.

## Prerequisites

1. **The app shell must already exist in ASC.**
   Create the app entry with bundle ID `com.rungie.claude-in-safari` at
   [appstoreconnect.apple.com → My Apps → (+) New App](https://appstoreconnect.apple.com/apps)
   before running this script. The sync script only updates metadata — it cannot
   create the app.

2. **An App Store Connect API key (`.p8`)**
   - Generate one at [ASC → Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api).
   - Role: App Manager (minimum).
   - Download the `.p8` file. **It can only be downloaded once.**
   - Store it outside the repo, e.g. `~/.appstore/AuthKey_XXXXXXXXXX.p8`.

3. **`.env.local` at the repo root** (gitignored — never commit this file)

   ```ini
   # Copy from .env.local.example and fill in real values.
   ASC_KEY_ID=XXXXXXXXXX
   ASC_ISSUER_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
   ASC_KEY_PATH=/Users/you/.appstore/AuthKey_XXXXXXXXXX.p8
   ```

The same three ASC credentials are used by the binary-upload shell scripts under
`app/scripts/` (`upload-to-appstore.sh`, `build-and-upload-to-appstore.sh`).

## Running the script

| Command | Effect |
|---------|--------|
| `bun asc:dry` | Fetch current ASC state, diff against `appstore/metadata.ts`, print what *would* change. No writes. |
| `bun asc:sync` | Apply all changes to ASC. Idempotent — re-running when nothing changed is a no-op. |
| `bun asc:pull` | Fetch current ASC state and print it as JSON, **for all locales**. Use this to inspect whatever was hand-entered in the web UI, then reconcile values into `metadata.ts`. |

## Order of operations (first run)

1. Create the app in the ASC web UI.
2. Create a first App Store version (e.g. `1.0.0`) — the sync script needs an
   editable version to update the description, keywords, and URLs.
3. Run `bun asc:pull` to inspect whatever is already set.
4. Reconcile `appstore/metadata.ts` against the pull.
5. Run `bun asc:dry` to preview changes.
6. Run `bun asc:sync` to push.

## What the script manages

| Resource | Fields |
|----------|--------|
| **App info** | Primary / secondary categories |
| **App info localization** *(per locale)* | Name, subtitle, privacy policy URL |
| **Age rating declaration** | All content questionnaire fields (full-replace) |
| **Version localization** *(per locale)* | Description, keywords, promotional text, what's new, support URL, marketing URL |
| **Version** | Copyright |
| **App review detail** | Contact (first/last/phone/email), review notes |

## Categories

- **Primary: Utilities** (`public.app-category.utilities`) — the closest fit for
  an assistive Safari-control utility (the Mac App Store has no dedicated
  Accessibility category).
- **Secondary: Developer Tools** (`public.app-category.developer-tools`) — the
  MCP/automation surface is developer-facing infrastructure; demoted from
  primary.

`LSApplicationCategoryType` in `app/ClaudeSafariConnector/Info.plist` is set to
`public.app-category.utilities` so the bundle and the store listing agree.

## Per-locale metadata (`LOCALIZED` map)

All localizable App Store text lives in the `LOCALIZED` map in
`appstore/metadata.ts`, keyed by ASC locale code. The targeted locales are
listed in `ASC_LOCALES`:

```
en-US  fr-FR  de-DE  es-MX  es-ES  it  pl  pt-BR
```

`Record<AscLocale, LocalizedListing>` is enforced at compile time — a missing or
extra key is a TypeScript error.

> **English-only today.** Only `en-US` is authored. The marketing site
> (`rungie.com/apps/claude-safari-connector`) is English-only — there are no
> localized privacy/support pages — so every non-English locale keeps its
> required prose (and URLs) `null` and is gate-skipped by the sync script. The
> full `ASC_LOCALES` set and the es-MX/es-ES mirror are preserved for parity with
> the shared model; when localized copy and localized site pages later exist,
> fill in the prose + per-locale URLs and the gate will start syncing them.

### All-or-nothing completeness gate

A locale is only synced when all four **required prose fields** are non-null:
`subtitle`, `description`, `keywords`, `promotionalText`. Until then the sync
script prints `⏭️ skipped` for that locale and moves on. This prevents a
partial/blank localization from ever being pushed to ASC.

`whatsNew` is NOT part of the completeness gate — it is a per-release field that
is written when non-null but does not block the locale from syncing.

### Spanish mirrors (es-MX / es-ES)

`es-MX` and `es-ES` are assigned the same copy object in code (spread), so they
cannot drift. When Spanish copy is authored, it is authored once
(neutral/Mexican Spanish) and both locales use the single `/es/` website segment
for all URLs.

### Localized URLs (no trailing slash)

Each locale has its own `supportUrl`, `privacyPolicyUrl`, and `marketingUrl`.
All page-path URLs omit trailing slashes. The en-US row is the only one
populated today:

| ASC locale | support | privacy | marketing |
|---|---|---|---|
| en-US | `https://rungie.com/apps/claude-safari-connector/support` | `https://rungie.com/apps/claude-safari-connector/privacy` | `https://rungie.com/apps#claude-safari-connector` |
| all others | `null` | `null` | `null` |

When localized site pages exist, follow the per-segment scheme from the shared
model (`/fr`, `/de`, `/es`, `/it`, `/pl`, `/pt-br`).

### Validation preflight

Before making any network call, `validateMetadata()` checks every non-null field
in `{name, subtitle, keywords, promotionalText, description}` against `LIMITS`
using **code-point length** (`[...val].length`, not UTF-16 units). Any violation
causes a hard exit with a clear per-locale error message. Runs on both
`--dry-run` and live sync.

## App review contact

`REVIEW_CONTACT.phoneNumber` and `REVIEW_CONTACT.emailAddress` are intentionally
blank pending the support-contact decision (see `docs/APP_STORE.md` "Contact —
TO FILL IN AT SUBMISSION"). Step 6 of the sync only pushes review detail when ALL
four contact fields are non-empty, so no placeholder ever reaches ASC. Fill those
in before the final `bun asc:sync`.

## `AppInfoLocalization.createAsync` workaround

`@expo/apple-utils` v2.1.21 (latest at authoring time) ships a broken
`AppInfoLocalization.createAsync` — it POSTs the wrong relationship
(`appStoreVersion` instead of `appInfo`) and omits the required `name`
attribute. `scripts/asc-sync.mjs` works around it with a direct
`POST /v1/appInfoLocalizations` (`createAppInfoLocalization()`), reusing the
library's `Token.getToken()` for the signed JWT. This is not a version-pin issue;
updating the library will not fix it.

## Screenshots / app preview video (future work)

Asset upload is not handled by this script. The full asset spec (6 screenshots,
30s app preview video, captions) lives in
[`docs/APP_STORE.md`](../docs/APP_STORE.md). When automated, the script will use
`AppScreenshot.createAsync` / `uploadAsync` from `@expo/apple-utils`.

## Editing metadata.ts

`appstore/metadata.ts` is the single source of truth. After any change, run
`bun asc:dry` to preview, then `bun asc:sync` to push.
