/**
 * scripts/asc-sync.mjs
 * App Store Connect metadata sync pipeline for MCP Connector (claude-safari-connector).
 *
 * Usage:
 *   bun scripts/asc-sync.mjs            -- push local metadata to ASC
 *   bun scripts/asc-sync.mjs --dry-run  -- diff local vs ASC, no writes
 *   bun scripts/asc-sync.mjs --pull     -- fetch ASC state, print it as JSON
 *
 * Credentials: create .env.local at the repo root (gitignored).
 * See .env.local.example for the required variables.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as meta from '../appstore/metadata.ts';

const { resolve, dirname } = path;

// ── Load .env.local ───────────────────────────────────────────────────────────

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dir, '..');
const ENV_PATH = resolve(ROOT, '.env.local');

if(existsSync(ENV_PATH)) {
    const envText = readFileSync(ENV_PATH, 'utf8');
    for(const line of envText.split('\n')) {
        const trimmed = line.trim();
        if(!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        const eq = trimmed.indexOf('=');
        if(eq === -1) {
            continue;
        }
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim().replaceAll(/^["']|["']$/g, '');
        if(!(key in process.env)) {
            process.env[key] = val;
        }
    }
}

// ── Validate credentials ──────────────────────────────────────────────────────

const REQUIRED_ENV = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_PATH'];
const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if(missing.length > 0) {
    console.error(
        `❌ Missing required env vars: ${missing.join(', ')}\n`
        + '   Create .env.local at the repo root (see .env.local.example).'
    );
    process.exit(1);
}

const KEY_PATH = resolve(/** @type {string} */ (process.env.ASC_KEY_PATH));
if(!existsSync(KEY_PATH)) {
    console.error(
        `❌ .p8 private key file not found: ${KEY_PATH}\n`
        + '   Download it from https://appstoreconnect.apple.com/access/integrations/api\n'
        + '   and set ASC_KEY_PATH in .env.local.'
    );
    process.exit(1);
}

// ── CLI flags ─────────────────────────────────────────────────────────────────

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const PULL = args.has('--pull');

if(DRY_RUN && PULL) {
    console.error('❌ --dry-run and --pull are mutually exclusive.');
    process.exit(1);
}

// ── Imports ───────────────────────────────────────────────────────────────────

const {
    App,
    Token,
    AppInfoLocalization,
} = await import('@expo/apple-utils');

// ── Auth context ──────────────────────────────────────────────────────────────

const p8Key = readFileSync(KEY_PATH, 'utf8');

const token = new Token({
    key:      p8Key,
    issuerId: /** @type {string} */ (process.env.ASC_ISSUER_ID),
    keyId:    /** @type {string} */ (process.env.ASC_KEY_ID),
});

/** @type {import('@expo/apple-utils').RequestContext} */
const ctx = { token };

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Create an appInfoLocalization via a direct ASC API POST, bypassing the buggy
 * @expo/apple-utils AppInfoLocalization.createAsync implementation.
 *
 * Library bug (v2.1.21, latest — won't be fixed by updating):
 *   AppInfoLocalization.createAsync builds the payload with relationship
 *   `appStoreVersion` (WRONG — should be `appInfo`) and a missing required
 *   `name` attribute, so Apple rejects it. The correct POST is built here.
 *
 * @param {import('@expo/apple-utils').RequestContext} reqCtx
 * @param {string} appInfoId — the editInfo.id
 * @param {{ locale: string, name: string|null, subtitle: string|null, privacyPolicyUrl: string|null }} attrs
 * @returns {Promise<import('@expo/apple-utils').AppInfoLocalization>}
 */
async function createAppInfoLocalization(reqCtx, appInfoId, attrs) {
    const tokenObj = /** @type {import('@expo/apple-utils').Token} */ (reqCtx.token);
    const jwt = await tokenObj.getToken();
    const body = {
        data: {
            type:       'appInfoLocalizations',
            attributes: {
                locale: attrs.locale,
                name:   attrs.name ?? '',
                ...(attrs.subtitle !== null && { subtitle: attrs.subtitle }),
                ...(attrs.privacyPolicyUrl !== null && { privacyPolicyUrl: attrs.privacyPolicyUrl }),
            },
            relationships: {
                appInfo: {
                    data: { type: 'appInfos', id: appInfoId },
                },
            },
        },
    };

    const response = await fetch('https://api.appstoreconnect.apple.com/v1/appInfoLocalizations', {
        method:  'POST',
        headers: {
            Authorization:  `Bearer ${jwt}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
    });

    if(!response.ok) {
        const text = await response.text();
        throw new Error(`ASC POST /v1/appInfoLocalizations failed (${response.status}): ${text}`);
    }

    const json = /** @type {{ data: { id: string, attributes: import('@expo/apple-utils').AppInfoLocalizationProps } }} */ (await response.json());
    const created = json.data;
    return new AppInfoLocalization(reqCtx, created.id, created.attributes);
}

/**
 * Pretty-print a two-column diff line.
 * @param {string} field
 * @param {unknown} remote
 * @param {unknown} local
 */
function diffLine(field, remote, local) {
    const r = JSON.stringify(remote) ?? 'null';
    const l = JSON.stringify(local) ?? 'null';
    if(r === l) {
        return;
    }
    console.log(`  ~ ${field}:\n      remote: ${r}\n      local:  ${l}`);
}

/**
 * The four required prose fields. A locale must have all four non-null to be
 * considered complete and eligible for syncing.
 * NOTE: whatsNew is NOT part of the completeness gate — it's a per-release field
 * that is written when non-null but does not block locale sync.
 */
const REQUIRED_PROSE = ['subtitle', 'description', 'keywords', 'promotionalText'];

/**
 * Returns true if all required prose fields for the locale are non-null.
 * @param {string} locale
 */
function isLocaleComplete(locale) {
    const L = meta.LOCALIZED[locale];
    return REQUIRED_PROSE.every(f => L[f] !== null);
}

/**
 * Validates all non-null limited fields against LIMITS using code-point length.
 * Exits with code 1 if any violation is found. Run before any network writes.
 */
function validateMetadata() {
    const limitedFields = ['name', 'subtitle', 'keywords', 'promotionalText', 'description'];
    const violations = [];

    for(const locale of meta.ASC_LOCALES) {
        const L = meta.LOCALIZED[locale];
        for(const field of limitedFields) {
            const val = L[field];
            if(val === null) {
                continue;
            }
            const limit = meta.LIMITS[field];
            const len = [...val].length; // code-point length, not UTF-16 units
            if(len > limit) {
                violations.push(`  ${locale}[${field}]: ${len} code points (limit ${limit})`);
            }
        }
    }

    if(violations.length > 0) {
        console.error('❌ Metadata validation failed — fields exceed their character limits:');
        for(const v of violations) {
            console.error(v);
        }
        process.exit(1);
    }
}

/**
 * Print a single entitlement's key + usage justification.
 * @param {import('../appstore/metadata.ts').SandboxEntitlementUsage} entry
 * @param {number} index
 */
function printSandboxEntry(entry, index) {
    console.log(`\n  ${index + 1}. ${entry.entitlementKey}`);
    console.log(`     ${entry.usageInformation}`);
}

/**
 * Print a PROMINENT reminder that the "App Sandbox Information" section is NOT
 * settable via the ASC REST API and must be verified by hand in the web UI.
 * Reads from meta.APP_SANDBOX_INFORMATION so it stays in lockstep with metadata.ts.
 */
function printSandboxReminder() {
    const bar = '='.repeat(78);
    console.log(`\n${bar}`);
    console.log('⚠️  MANUAL STEP REQUIRED — App Sandbox Information (web UI only)');
    console.log(bar);
    console.log('The per-entitlement "App Sandbox Information" usage descriptions CANNOT be');
    console.log('set via the App Store Connect API. You MUST verify, in the ASC web UI, that');
    console.log('the "App Sandbox Information" section matches the following EXACTLY:');
    for(const [index, entry] of meta.APP_SANDBOX_INFORMATION.entries()) {
        printSandboxEntry(entry, index);
    }
    console.log(`\n${bar}\n`);
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
    validateMetadata();

    console.log(`\n🔍 Finding app: ${meta.BUNDLE_ID}`);
    const app = await App.findAsync(ctx, { bundleId: meta.BUNDLE_ID });
    if(!app) {
        console.error(
            `❌ App not found in App Store Connect: ${meta.BUNDLE_ID}\n`
            + '   The app shell must exist in ASC before running this script.\n'
            + '   Create it at https://appstoreconnect.apple.com → My Apps → (+) New App.'
        );
        process.exit(1);
    }
    console.log(`✅ Found app: ${app.attributes.name} (id=${app.id})`);

    await (PULL ? runPull(app) : runSync(app, DRY_RUN));
}

// ── --pull ────────────────────────────────────────────────────────────────────

async function runPull(app) {
    console.log('\n📥 Pulling current ASC state...');

    const appInfos = await app.getAppInfoAsync();
    const editInfo = appInfos.find(i => i.attributes.appStoreState !== 'READY_FOR_SALE') ?? appInfos[0];

    const infoLocalizationsByLocale = {};
    let ageRatingAttributes = null;
    let categories = null;
    if(editInfo) {
        categories = {
            primaryCategory:   editInfo.attributes.primaryCategory?.id ?? editInfo.attributes.primaryCategory,
            secondaryCategory: editInfo.attributes.secondaryCategory?.id ?? editInfo.attributes.secondaryCategory,
            primaryLocale:     editInfo.attributes.primaryLocale,
        };
        const locs = await editInfo.getLocalizationsAsync();
        for(const loc of locs) {
            infoLocalizationsByLocale[loc.attributes.locale] = {
                locale:            loc.attributes.locale,
                name:              loc.attributes.name,
                subtitle:          loc.attributes.subtitle,
                privacyPolicyUrl:  loc.attributes.privacyPolicyUrl,
                privacyChoicesUrl: loc.attributes.privacyChoicesUrl,
            };
        }

        const ageRating = await editInfo.getAgeRatingDeclarationAsync();
        ageRatingAttributes = ageRating ? ageRating.attributes : null;
    }

    const editVersion = await app.getEditAppStoreVersionAsync({ platform: 'MAC_OS' });
    const versionLocalizationsByLocale = {};
    if(editVersion) {
        const vlocs = await editVersion.getLocalizationsAsync();
        for(const vloc of vlocs) {
            versionLocalizationsByLocale[vloc.attributes.locale] = {
                locale:          vloc.attributes.locale,
                description:     vloc.attributes.description,
                keywords:        vloc.attributes.keywords,
                marketingUrl:    vloc.attributes.marketingUrl,
                supportUrl:      vloc.attributes.supportUrl,
                promotionalText: vloc.attributes.promotionalText,
                whatsNew:        vloc.attributes.whatsNew,
            };
        }
    }

    console.log('\nCurrent ASC state:');
    console.log(JSON.stringify({
        appName:              app.attributes.name,
        primaryLocale:        app.attributes.primaryLocale,
        bundleId:             app.attributes.bundleId,
        appInfo:              categories,
        ageRatingDeclaration: ageRatingAttributes,
        infoLocalizations:    infoLocalizationsByLocale,
        versionLocalizations: versionLocalizationsByLocale,
    }, null, 2));

    console.log('\n✅ Pull complete. Reconcile appstore/metadata.ts with the above values.');
}

// ── --sync / default ──────────────────────────────────────────────────────────

/**
 * Step 1: primary / secondary categories.
 * @param {import('@expo/apple-utils').AppInfo} editInfo
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncCategories(editInfo, dryRun) {
    console.log('\nStep 1: App info / categories');
    let changed = false;
    const infoChanges = {};
    // primaryCategory / secondaryCategory come back as AppCategory objects with an
    // `.id` string — compare against .id, not the object itself.
    const remotePrimary = editInfo.attributes.primaryCategory?.id ?? editInfo.attributes.primaryCategory;
    const remoteSecondary = editInfo.attributes.secondaryCategory?.id ?? editInfo.attributes.secondaryCategory;
    if(meta.PRIMARY_CATEGORY && remotePrimary !== meta.PRIMARY_CATEGORY) {
        diffLine('primaryCategory', remotePrimary, meta.PRIMARY_CATEGORY);
        infoChanges.primaryCategory = meta.PRIMARY_CATEGORY;
        changed = true;
    }
    if(meta.SECONDARY_CATEGORY && remoteSecondary !== meta.SECONDARY_CATEGORY) {
        diffLine('secondaryCategory', remoteSecondary, meta.SECONDARY_CATEGORY);
        infoChanges.secondaryCategory = meta.SECONDARY_CATEGORY;
        changed = true;
    }

    if(Object.keys(infoChanges).length > 0 && !dryRun) {
        await editInfo.updateCategoriesAsync({
            primaryCategory:   meta.PRIMARY_CATEGORY,
            secondaryCategory: meta.SECONDARY_CATEGORY ?? undefined,
        });
        console.log('  ✅ Categories updated');
    } else if(Object.keys(infoChanges).length === 0) {
        console.log('  ✅ Categories up to date');
    }
    return changed;
}

/**
 * Step 2: app-info localizations (name, subtitle, privacy URL) per locale.
 * @param {import('@expo/apple-utils').AppInfo} editInfo
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncInfoLocalizations(editInfo, dryRun) {
    console.log('\nStep 2: App info localization (name, subtitle, privacy URL) — all locales');
    let changed = false;
    const infoLocs = await editInfo.getLocalizationsAsync();

    for(const locale of meta.ASC_LOCALES) {
        if(!isLocaleComplete(locale)) {
            console.log(`  ⏭️  ${locale}: skipped (required prose not yet complete)`);
            continue;
        }

        const L = meta.LOCALIZED[locale];
        let infoLoc = infoLocs.find(l => l.attributes.locale === locale);

        if(!infoLoc) {
            console.log(`  ℹ️  ${locale}: no app-info localization found, will create.`);
            if(!dryRun) {
                infoLoc = await createAppInfoLocalization(ctx, editInfo.id, {
                    locale,
                    name:             L.name,
                    subtitle:         L.subtitle,
                    privacyPolicyUrl: L.privacyPolicyUrl,
                });
            }
        }

        if(infoLoc) {
            changed = await applyInfoLocalization(infoLoc, locale, L, dryRun) || changed;
        }
    }
    return changed;
}

/**
 * Apply name/subtitle/privacyPolicyUrl to a single info localization.
 * @returns {Promise<boolean>} true if anything changed
 */
async function applyInfoLocalization(infoLoc, locale, L, dryRun) {
    let changed = false;
    const locChanges = {};
    const locFull = {};

    const infoFields = /** @type {const} */ ([
        ['name', L.name],
        ['subtitle', L.subtitle],
        ['privacyPolicyUrl', L.privacyPolicyUrl],
    ]);

    for(const [field, local] of infoFields) {
        if(local === null) {
            continue;
        }
        locFull[field] = local;
        const remote = infoLoc.attributes[field];
        if(remote !== local) {
            diffLine(`${locale}/${field}`, remote, local);
            locChanges[field] = local;
            changed = true;
        }
    }

    if(Object.keys(locChanges).length > 0 && !dryRun) {
        await infoLoc.updateAsync(locFull);
        console.log(`  ✅ ${locale}: app info localization updated`);
    } else if(Object.keys(locChanges).length === 0) {
        console.log(`  ✅ ${locale}: app info localization up to date`);
    }
    return changed;
}

/**
 * Step 3: age rating declaration (full-replace PATCH).
 * @param {import('@expo/apple-utils').AppInfo} editInfo
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncAgeRating(editInfo, dryRun) {
    console.log('\nStep 3: Age rating declaration');
    let changed = false;
    const ageRating = await editInfo.getAgeRatingDeclarationAsync();
    if(!ageRating) {
        console.warn('  ⚠️  No age rating declaration found.');
        return false;
    }
    const ageChanges = {};
    const ageFull = { ...meta.AGE_RATING_DECLARATION };
    for(const [key, val] of Object.entries(meta.AGE_RATING_DECLARATION)) {
        const remote = ageRating.attributes[key];
        if(remote !== val) {
            diffLine(key, remote, val);
            ageChanges[key] = val;
            changed = true;
        }
    }
    if(Object.keys(ageChanges).length > 0 && !dryRun) {
        await ageRating.updateAsync(ageFull);
        console.log('  ✅ Age rating declaration updated');
    } else if(Object.keys(ageChanges).length === 0) {
        console.log('  ✅ Age rating up to date');
    }
    return changed;
}

/**
 * Step 4: version localizations (description, keywords, promo, URLs) per locale.
 * @param {import('@expo/apple-utils').AppStoreVersion} editVersion
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncVersionLocalizations(editVersion, dryRun) {
    console.log('\nStep 4: Version localization (description, keywords, URLs) — all locales');
    let changed = false;
    const vlocs = await editVersion.getLocalizationsAsync();

    for(const locale of meta.ASC_LOCALES) {
        if(!isLocaleComplete(locale)) {
            console.log(`  ⏭️  ${locale}: skipped (required prose not yet complete)`);
            continue;
        }

        const L = meta.LOCALIZED[locale];
        let vLoc = vlocs.find(l => l.attributes.locale === locale);

        if(!vLoc) {
            console.log(`  ℹ️  ${locale}: no version localization found, will create.`);
            if(!dryRun) {
                vLoc = await editVersion.createLocalizationAsync({ locale });
            }
        }

        if(vLoc) {
            changed = await applyVersionLocalization(vLoc, locale, L, dryRun) || changed;
        }
    }
    return changed;
}

/**
 * Apply version-level fields to a single version localization (full-replace).
 * @returns {Promise<boolean>} true if anything changed
 */
async function applyVersionLocalization(vLoc, locale, L, dryRun) {
    let changed = false;
    const vChanges = {};
    const vFull = {};

    const versionFields = /** @type {const} */ ([
        ['description', L.description],
        ['keywords', L.keywords],
        ['promotionalText', L.promotionalText],
        ['supportUrl', L.supportUrl],
        ['marketingUrl', L.marketingUrl],
        ['whatsNew', L.whatsNew],
    ]);

    for(const [field, local] of versionFields) {
        if(local === null) {
            if(field !== 'whatsNew') {
                console.log(`  ⚠️  ${locale}/${field} is null — skipped.`);
            }
            continue;
        }
        vFull[field] = local;
        const remote = vLoc.attributes[field];
        if(remote !== local) {
            diffLine(`${locale}/${field}`, remote, local);
            vChanges[field] = local;
            changed = true;
        }
    }

    if(Object.keys(vChanges).length > 0 && !dryRun) {
        await vLoc.updateAsync(vFull);
        console.log(`  ✅ ${locale}: version localization updated`);
    } else if(Object.keys(vChanges).length === 0) {
        console.log(`  ✅ ${locale}: version localization up to date`);
    }
    return changed;
}

/**
 * Step 5: copyright.
 * @param {import('@expo/apple-utils').AppStoreVersion} editVersion
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncCopyright(editVersion, dryRun) {
    console.log('\nStep 5: Copyright');
    const remoteCopyright = editVersion.attributes.copyright;
    if(remoteCopyright !== meta.COPYRIGHT) {
        diffLine('copyright', remoteCopyright, meta.COPYRIGHT);
        if(!dryRun) {
            await editVersion.updateAsync({ copyright: meta.COPYRIGHT });
            console.log('  ✅ Copyright updated');
        }
        return true;
    }
    console.log('  ✅ Copyright up to date');
    return false;
}

/**
 * Step 6: App Review contact + notes.
 * Contact fields are only pushed when ALL four are non-empty — the
 * support-contact decision is pending (see metadata REVIEW_CONTACT), so blank
 * placeholders are never sent to ASC.
 * @param {import('@expo/apple-utils').AppStoreVersion} editVersion
 * @param {boolean} dryRun
 * @returns {Promise<boolean>} true if anything changed
 */
async function syncReviewDetail(editVersion, dryRun) {
    console.log('\nStep 6: App Review contact / notes');
    const C = meta.REVIEW_CONTACT;
    const contactComplete = Boolean(C.firstName && C.lastName && C.phoneNumber && C.emailAddress);
    if(!contactComplete) {
        console.log('  ⏭️  Review contact incomplete (phone/email pending) — skipped to avoid pushing placeholders.');
        return false;
    }

    const reviewFull = {
        contactFirstName:    C.firstName,
        contactLastName:     C.lastName,
        contactPhone:        C.phoneNumber,
        contactEmail:        C.emailAddress,
        demoAccountRequired: false,
        demoAccountName:     null,
        demoAccountPassword: null,
        notes:               meta.REVIEW_NOTES,
    };

    const reviewDetail = await editVersion.getAppStoreReviewDetailAsync();
    if(!reviewDetail) {
        console.log('  ℹ️  No review detail found; will create.');
        if(dryRun) {
            console.log('  ~ reviewDetail: (none) → would create with contact + notes');
        } else {
            await editVersion.createReviewDetailAsync(reviewFull);
            console.log('  ✅ Review detail created');
        }
        return true;
    }

    const reviewChanges = {};
    for(const [field, local] of Object.entries(reviewFull)) {
        const remote = reviewDetail.attributes[field];
        if(remote !== local) {
            diffLine(field, remote, local);
            reviewChanges[field] = local;
        }
    }

    if(Object.keys(reviewChanges).length > 0) {
        if(!dryRun) {
            await reviewDetail.updateAsync(reviewFull);
            console.log('  ✅ Review detail updated');
        }
        return true;
    }
    console.log('  ✅ Review detail up to date');
    return false;
}

async function runSync(app, dryRun) {
    const mode = dryRun ? '🔎 DRY RUN — no changes will be written' : '🚀 Syncing metadata to ASC';
    console.log(`\n${mode}`);

    let changed = false;

    const appInfos = await app.getAppInfoAsync();
    const editInfo = appInfos.find(i => i.attributes.appStoreState !== 'READY_FOR_SALE') ?? appInfos[0];

    if(editInfo) {
        changed = await syncCategories(editInfo, dryRun) || changed;
        changed = await syncInfoLocalizations(editInfo, dryRun) || changed;
        changed = await syncAgeRating(editInfo, dryRun) || changed;
    } else {
        console.warn('\nStep 1-3: ⚠️  No editable AppInfo found. Create a new version in ASC first.');
    }

    const editVersion = await app.getEditAppStoreVersionAsync({ platform: 'MAC_OS' });
    if(editVersion) {
        changed = await syncVersionLocalizations(editVersion, dryRun) || changed;
        changed = await syncCopyright(editVersion, dryRun) || changed;
        changed = await syncReviewDetail(editVersion, dryRun) || changed;
    } else {
        console.warn('\nStep 4-6: ⚠️  No editable App Store version found. Create one in ASC first.');
    }

    console.log('');
    if(dryRun) {
        console.log(changed
            ? '🔎 Dry run complete — changes shown above would be applied.'
            : '✅ Dry run complete — ASC is already in sync with local metadata.');
        console.log('   Run without --dry-run to apply.');
    } else {
        console.log(changed
            ? '✅ Sync complete — metadata pushed to App Store Connect.'
            : '✅ Sync complete — nothing to update (already in sync).');
    }

    console.log('\nℹ️  Screenshots / app preview video: not handled by this script.');
    console.log('   See appstore/README.md and docs/APP_STORE.md for the asset workflow.');

    printSandboxReminder();
}

try {
    await main();
} catch (err) {
    console.error('\n❌ Fatal error:', err.message ?? err);
    if(process.env.DEBUG) {
        console.error(err);
    }
    process.exit(1);
}
