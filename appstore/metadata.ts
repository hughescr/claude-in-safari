/**
 * appstore/metadata.ts
 * Source-of-truth for all App Store Connect metadata that `scripts/asc-sync.mjs`
 * reads and pushes.
 *
 * ── Deliberate deviation from the pocket-jesus source model ───────────────────
 * pocket-jesus's appstore/metadata.ts imports `SupportedLocale` from
 * `../src/i18n/types`. THIS project has no i18n module (no `src/i18n`, no
 * `SupportedLocale` anywhere in the TS tree), so the `appstore/` directory is
 * kept fully SELF-CONTAINED here: the in-app locale type is defined inline below
 * (`SupportedLocale`) rather than imported. This makes `appstore/` extractable
 * into its own shared repo later without dragging in a cross-package import.
 * Everything else (ASC_LOCALES set, LocalizedListing, LIMITS, the completeness
 * gate, es-MX/es-ES mirroring, per-locale URL scheme, code-point validation)
 * is structurally identical to pocket-jesus for cross-project parity.
 *
 * This app is English-only on the marketing site (no localized privacy/support
 * pages exist), so every non-en locale keeps its required prose null and is
 * therefore skipped by the all-or-nothing completeness gate in asc-sync.mjs.
 */

import { type AgeRatingDeclarationProps, AppCategoryId  } from '@expo/apple-utils';

// In-app locale codes. Defined inline (see top-of-file deviation note) instead
// of importing from a non-existent src/i18n module. This project currently ships
// a single locale; the type is kept as a parity placeholder for the shared model.
type SupportedLocale = 'en';

// Pull the Rating enum values for age-rating declarations.
const Rating = {
    NONE:                'NONE',
    INFREQUENT_OR_MILD:  'INFREQUENT_OR_MILD',
    FREQUENT_OR_INTENSE: 'FREQUENT_OR_INTENSE',
} as const;

// ── App identity ─────────────────────────────────────────────────────────────

export const BUNDLE_ID = 'com.rungie.claude-in-safari';

/** Numeric App Store Connect "Apple ID" (adamId) for this app. The sync script resolves the app by BUNDLE_ID; this is recorded for self-documentation and as a disambiguator. */
export const APP_STORE_APP_ID = '6772428830';

// ── ASC locale registry ───────────────────────────────────────────────────────

/**
 * All ASC localizations targeted by the sync script. Kept identical to the
 * pocket-jesus set for cross-project parity, even though this app authors prose
 * only for en-US — the other locales stay null-prose and are gate-skipped.
 */
export const ASC_LOCALES = ['en-US', 'fr-FR', 'de-DE', 'es-MX', 'es-ES', 'it', 'pl', 'pt-BR'] as const;
export type AscLocale = (typeof ASC_LOCALES)[number];

/** Primary locale for App Store listing. */
export const PRIMARY_LOCALE: AscLocale = 'en-US';

/** Character limits for App Store text fields. Validation uses code-point length. */
export const LIMITS = {
    name:            30,
    subtitle:        30,
    keywords:        100,
    promotionalText: 170,
    description:     4000,
} as const;

// ── Per-locale listing shape ───────────────────────────────────────────────────

export interface LocalizedListing {
    /**
   * App name shown on the store page and search results.
   * App-info-level; max 30 code points.
   */
    name: string | null

    /**
   * Subtitle shown below the app name in search results.
   * App-info-level; localized, max 30 code points. REQUIRED by the gate.
   */
    subtitle: string | null

    /**
   * Privacy policy URL. App-info-level; localized /{seg}/privacy, no trailing slash.
   */
    privacyPolicyUrl: string | null

    /**
   * Full description shown on the App Store product page.
   * Version-level; localized, max 4000 code points. REQUIRED by the gate.
   */
    description: string | null

    /**
   * Comma-separated keywords for App Store search.
   * Version-level; localized, max 100 code points total. REQUIRED by the gate.
   */
    keywords: string | null

    /**
   * Promotional text shown below the title on the product page.
   * Version-level; localized, max 170 code points. REQUIRED by the gate.
   */
    promotionalText: string | null

    /**
   * "What's New" release notes shown in the update section.
   * Version-level; localized per-release. May be null between releases.
   * NOT part of the completeness gate.
   */
    whatsNew: string | null

    /**
   * Marketing URL linked from the App Store product page.
   * Version-level; localized /{seg}, no trailing slash.
   * en-US uses the dedicated app path https://rungie.com/apps/claude-safari-connector.
   */
    marketingUrl: string | null

    /**
   * Support URL linked from the App Store product page.
   * Version-level; localized /{seg}/support, no trailing slash.
   */
    supportUrl: string | null
}

// ── Per-locale listings ────────────────────────────────────────────────────────
// Only en-US is authored. The marketing site (rungie.com/apps/claude-safari-connector)
// is English-only — there are no localized privacy/support pages — so non-English
// locales keep their required prose (and URLs) null and are skipped by the
// completeness gate in asc-sync.mjs. The ASC_LOCALES set and the es-MX/es-ES
// mirror are preserved for parity with the shared model; when localized copy and
// localized site pages later exist, fill in the prose + per-locale URLs and the
// gate will start syncing them.

/**
 * Shared Spanish entry. Authored once (neutral/Mexican Spanish) and assigned to
 * both es-MX and es-ES so they cannot drift. Currently null-prose (no Spanish
 * copy or Spanish site pages exist yet) — kept as a parity placeholder.
 */
const esEntry: LocalizedListing = {
    name:             'MCP Connector',
    subtitle:         null,
    privacyPolicyUrl: null,
    description:      null,
    keywords:         null,
    promotionalText:  null,
    whatsNew:         null,
    marketingUrl:     null,
    supportUrl:       null,
};

/**
 * Localized App Store listing data, keyed by ASC locale code.
 * Record<AscLocale, …> enforces that every targeted locale is present — a
 * missing or extra key is a TypeScript compile error.
 */
export const LOCALIZED: Record<AscLocale, LocalizedListing> = {
    'en-US': {
        name:             'MCP Connector',
        // Seeded from the live ASC state (asc:pull). The canonical privacy/support
        // URLs here drop the trailing slash that ASC currently stores; docs/APP_STORE.md
        // is the authored spec and the sync will normalize ASC to no-trailing-slash.
        subtitle:         'Browser automation via MCP',
        privacyPolicyUrl: 'https://rungie.com/apps/claude-safari-connector/privacy',
        description:      `MCP Connector brings Safari into the tool surface of any MCP-compatible AI client. It exposes 20 browser-automation tools — navigate, click, type, screenshot, read pages, capture console logs, inspect network activity — over a local Model Context Protocol (MCP) connection. Any MCP client — Claude Code, Claude Desktop, Codex, opencode, and others — that registers the connector gains the same browser-control capabilities that Claude in Chrome provides, but targeting Safari instead.

The connector ships as a single Mac app. It includes a Safari extension for the browser side and a native macOS app interface for first-launch setup and permissions management. The app starts the local connection automatically when your client launches it; there is no separate background service to set up.

What you can do with it

• Navigate Safari tabs to any URL, open and close tabs, and inspect every open tab across the current profile — not just tabs the connector opened.
• Read the contents and structure of any page, extract text, and search by selector or content.
• Click, type, scroll, and drag. The connector controls Safari directly once you grant permission, with a built-in fallback otherwise.
• Capture screenshots of the visible viewport on demand.
• Capture a page's console logs and inspect the network requests a page makes.
• Batch several actions into a single step.

Setup in three steps

1. Launch the app. For Claude Code or Claude Desktop, click "Connect to Claude" to register the connector automatically; any other MCP client connects by pointing its MCP config at the app — the app shows the full path.
2. In Safari → Settings → Extensions, enable the MCP Connector extension.
3. Restart your MCP client session. The Safari tools become available in your client immediately.

Hands-free and assistive control

Because every interaction is driven by natural language through your AI client, MCP Connector also works as an assistive way to drive Safari. People with motor impairments who find a mouse or trackpad difficult, or people with low vision who prefer to ask for what they want rather than hunt across the screen, can browse, read pages aloud through their client, fill forms, and click links entirely by voice or text — no precise pointing required. It complements, and does not replace, the system accessibility features built into macOS and Safari.

Privacy

No analytics, no telemetry, and no outbound network calls. Everything stays on your Mac, flowing only between Safari, the app, and your AI client. Data flows only through the user's locally-installed MCP client. Nothing is stored on disk beyond the connector registration and a saved reference to your config file. See the full privacy policy at the URL listed in this submission.

Not affiliated with Anthropic, OpenAI, or any other client vendor. Claude, Codex, Cursor, and other product names are trademarks of their respective owners, referenced here only to describe interoperability.`,
        keywords:        'claude,anthropic,codex,opencode,cursor,cline,browser,developer,scripting,webextension,llm,ai,agent',
        promotionalText: 'Let Claude, Codex & other MCP clients drive Safari. 20 tools — navigate, click, type, screenshot, read pages, capture console + network — same as Claude in Chrome.',
        // Initial release has no editable "What's New" (Apple disallows it on a
        // first version). Text preserved here for the first UPDATE:
        //
        //   Initial release.
        //
        //   • 20 browser-automation tools for Safari, mirroring the Claude in Chrome connector surface.
        //   • Navigate, read pages, click, type, scroll, drag, and screenshot any Safari tab.
        //   • Full tab visibility: see every open tab in the current Safari profile, not just connector-managed ones.
        //   • Controls Safari directly once you grant permission, with a built-in fallback otherwise.
        //   • Capture a page's console logs and inspect the network requests a page makes.
        //   • Batch several actions into a single step.
        //   • Auto-launches Safari on the first tool call if Safari is not running.
        //   • First-launch setup registers the connector in your Claude config file automatically (Claude Code and Claude Desktop supported).
        //   • Works with any MCP client — Codex, opencode, Cursor, and more — by adding the app to that client's MCP config.
        //   • Multi-session support: multiple MCP clients can share the same Safari instance simultaneously.
        whatsNew:        null,
        marketingUrl:    'https://rungie.com/apps/claude-safari-connector',
        supportUrl:      'https://rungie.com/apps/claude-safari-connector/support',
    },

    // ── Non-English locales: null-prose, gate-skipped ──────────────────────────
    // No localized marketing copy and no localized site pages exist yet, so these
    // stay null and asc-sync.mjs prints "⏭️ skipped" for them. URLs are also null
    // because the site has no /{seg}/ paths for these locales (English-only Hugo).
    'fr-FR': {
        name:             'MCP Connector',
        subtitle:         null,
        privacyPolicyUrl: null,
        description:      null,
        keywords:         null,
        promotionalText:  null,
        whatsNew:         null,
        marketingUrl:     null,
        supportUrl:       null,
    },

    'de-DE': {
        name:             'MCP Connector',
        subtitle:         null,
        privacyPolicyUrl: null,
        description:      null,
        keywords:         null,
        promotionalText:  null,
        whatsNew:         null,
        marketingUrl:     null,
        supportUrl:       null,
    },

    'es-MX': esEntry,
    'es-ES': { ...esEntry },

    it: {
        name:             'MCP Connector',
        subtitle:         null,
        privacyPolicyUrl: null,
        description:      null,
        keywords:         null,
        promotionalText:  null,
        whatsNew:         null,
        marketingUrl:     null,
        supportUrl:       null,
    },

    pl: {
        name:             'MCP Connector',
        subtitle:         null,
        privacyPolicyUrl: null,
        description:      null,
        keywords:         null,
        promotionalText:  null,
        whatsNew:         null,
        marketingUrl:     null,
        supportUrl:       null,
    },

    'pt-BR': {
        name:             'MCP Connector',
        subtitle:         null,
        privacyPolicyUrl: null,
        description:      null,
        keywords:         null,
        promotionalText:  null,
        whatsNew:         null,
        marketingUrl:     null,
        supportUrl:       null,
    },
};

// ── App → ASC locale map ──────────────────────────────────────────────────────

/**
 * Maps in-app SupportedLocale codes to their ASC locale codes.
 * ASC_LOCALES is the authoritative sync list; it intentionally includes locales
 * (e.g. 'es-ES', the Spain mirror) with no distinct in-app locale.
 */
export const APP_TO_ASC_LOCALE = {
    en: 'en-US',
} as const satisfies Record<SupportedLocale, AscLocale>;

// ── Re-exports for backward compatibility ─────────────────────────────────────
// Derived from the primary locale's LOCALIZED entry so there is a single source
// of truth.

/** @deprecated Use LOCALIZED[PRIMARY_LOCALE].name instead. */
export const APP_NAME: string = LOCALIZED[PRIMARY_LOCALE].name!;
/** @deprecated Use LOCALIZED[PRIMARY_LOCALE].supportUrl instead. */
export const SUPPORT_URL: string = LOCALIZED[PRIMARY_LOCALE].supportUrl!;
/** @deprecated Use LOCALIZED[PRIMARY_LOCALE].marketingUrl instead. */
export const MARKETING_URL: string = LOCALIZED[PRIMARY_LOCALE].marketingUrl!;
/** @deprecated Use LOCALIZED[PRIMARY_LOCALE].privacyPolicyUrl instead. */
export const PRIVACY_POLICY_URL: string = LOCALIZED[PRIMARY_LOCALE].privacyPolicyUrl!;

// ── Categories ────────────────────────────────────────────────────────────────
// Primary: UTILITIES — the closest fit for an assistive Safari-control utility
//   (the Mac App Store has no dedicated Accessibility category).
// Secondary: DEVELOPER_TOOLS — the connector's MCP/automation surface is
//   developer-facing infrastructure; demoted from primary.
// Both are wired through editInfo.updateCategoriesAsync() in asc-sync.mjs.
// LSApplicationCategoryType in the app's Info.plist is set to
// public.app-category.utilities to match the primary store category.

export const PRIMARY_CATEGORY: AppCategoryId = AppCategoryId.UTILITIES;
export const SECONDARY_CATEGORY: AppCategoryId | null = AppCategoryId.DEVELOPER_TOOLS;

// ── Age rating ────────────────────────────────────────────────────────────────
//
// 4+ (all "none" on the questionnaire). Seeded verbatim from the live ASC
// age-rating declaration (asc:pull): every field matches what is already
// accepted in App Store Connect, including unrestrictedWebAccess: false — the
// connector drives Safari only on explicit tool invocation and is not a
// general-purpose browser the user navigates themselves. Kept aligned with ASC
// to avoid an unintended age-rating escalation.
//
// All 27 live fields are populated so Step 3 of asc-sync can do a clean
// full-replace PATCH with no omissions.
//
// NOTE on type annotation: AgeRatingDeclarationProps includes two deprecated
// `never`-typed fields (gamblingAndContests, seventeenPlus) that cannot be set.
// We use Partial<AgeRatingDeclarationProps> — the same type updateAsync() accepts —
// so tsc accepts the object without requiring the two unsettable fossil fields.
// All 27 live fields are explicitly listed below (complete, not partial in intent).
export const AGE_RATING_DECLARATION: Partial<AgeRatingDeclarationProps> = {
    advertising:                                 false,
    alcoholTobaccoOrDrugUseOrReferences:         Rating.NONE as AgeRatingDeclarationProps['alcoholTobaccoOrDrugUseOrReferences'],
    ageAssurance:                                false,
    ageRatingOverride:                           'NONE' as AgeRatingDeclarationProps['ageRatingOverride'],
    ageRatingOverrideV2:                         'NONE' as AgeRatingDeclarationProps['ageRatingOverrideV2'],
    contests:                                    Rating.NONE as AgeRatingDeclarationProps['contests'],
    developerAgeRatingInfoUrl:                   null,
    gambling:                                    false,
    gamblingSimulated:                           Rating.NONE as AgeRatingDeclarationProps['gamblingSimulated'],
    gunsOrOtherWeapons:                          Rating.NONE as AgeRatingDeclarationProps['gunsOrOtherWeapons'],
    healthOrWellnessTopics:                      false,
    horrorOrFearThemes:                          Rating.NONE as AgeRatingDeclarationProps['horrorOrFearThemes'],
    kidsAgeBand:                                 null,
    koreaAgeRatingOverride:                      'NONE' as AgeRatingDeclarationProps['koreaAgeRatingOverride'],
    lootBox:                                     false,
    matureOrSuggestiveThemes:                    Rating.NONE as AgeRatingDeclarationProps['matureOrSuggestiveThemes'],
    medicalOrTreatmentInformation:               Rating.NONE as AgeRatingDeclarationProps['medicalOrTreatmentInformation'],
    messagingAndChat:                            false,
    parentalControls:                            false,
    profanityOrCrudeHumor:                       Rating.NONE as AgeRatingDeclarationProps['profanityOrCrudeHumor'],
    sexualContentGraphicAndNudity:               Rating.NONE as AgeRatingDeclarationProps['sexualContentGraphicAndNudity'],
    sexualContentOrNudity:                       Rating.NONE as AgeRatingDeclarationProps['sexualContentOrNudity'],
    // Matches the live ASC declaration: the connector is not a user-navigable
    // general-purpose browser, so unrestricted web access is declared false.
    unrestrictedWebAccess:                       false,
    userGeneratedContent:                        false,
    violenceCartoonOrFantasy:                    Rating.NONE as AgeRatingDeclarationProps['violenceCartoonOrFantasy'],
    violenceRealistic:                           Rating.NONE as AgeRatingDeclarationProps['violenceRealistic'],
    violenceRealisticProlongedGraphicOrSadistic: Rating.NONE as AgeRatingDeclarationProps['violenceRealisticProlongedGraphicOrSadistic'],
};

// ── App Sandbox Information (per-entitlement usage descriptions) ────────────────
//
// IMPORTANT: This section is NOT settable via the App Store Connect REST API.
// As of 2026-06 the per-entitlement "App Sandbox Information" usage descriptions
// are absent from the ASC OpenAPI spec, from @expo/apple-utils, and from
// fastlane — there is no API resource for them. They must be entered MANUALLY in
// the ASC web UI ("App Sandbox Information" section), per version.
//
// The data is stored here for two reasons:
//   1. Version control — the authored usage justifications live in the repo and
//      change history is tracked, instead of existing only in the web UI.
//   2. Drive the asc-sync reminder — asc:sync / asc:dry read this constant and
//      print a prominent banner instructing the operator to verify the web UI
//      matches exactly (see scripts/asc-sync.mjs).
//
// If Apple later adds an API resource for this section, wire these entries into a
// real sync step — the shape (entitlementKey + usageInformation) is already
// structured to map onto such an endpoint.

export interface SandboxEntitlementUsage {
    /** The sandbox entitlement key as it appears in the .entitlements file. */
    entitlementKey: string

    /** The per-entitlement usage justification entered in the ASC web UI. */
    usageInformation: string
}

export const APP_SANDBOX_INFORMATION: SandboxEntitlementUsage[] = [
    {
        entitlementKey:   'com.apple.security.files.user-selected.read-write',
        usageInformation: 'Used during onboarding when the user explicitly selects their Claude Desktop config file (claude_desktop_config.json) or ~/.claude.json via NSOpenPanel. Access is persisted as a security-scoped bookmark so the user only grants permission once. The sandbox blocks blind reads of ~; the NSOpenPanel-issued bookmark is the only way to read those files.',
    },
    {
        entitlementKey:   'com.apple.security.network.client',
        usageInformation: 'Local Unix-domain socket IPC between the embedded Safari Web Extension (.appex) and the host app inside the shared App Group container. The macOS sandbox classifies Unix-socket connect() calls as network-client operations. No outbound TCP/UDP traffic; the connector makes no network calls of its own.',
    },
    {
        entitlementKey:   'com.apple.security.temporary-exception.apple-events',
        usageInformation: "Sandbox bundle-ID resolution gate for Apple Events to Safari. Required because Safari publishes no com.apple.security.scripting-targets access group, so Apple's documented path (TQA QA1888) for sandboxed Apple Events is this entitlement. Scoped solely to com.apple.Safari. Two code paths use it: resize_window (AppleScript-driven window framing) and the computer tool's keyboard window-ordering (reorders Safari's internal window stack without raising Safari at the app level). User consent still required at runtime via the standard TCC automation prompt.",
    },
];

// ── Copyright ─────────────────────────────────────────────────────────────────

/** Copyright string displayed on the App Store version. Stored on AppStoreVersion.copyright. */
export const COPYRIGHT = '2026 Craig R. Hughes';

// ── App Review contact + notes ─────────────────────────────────────────────────

/**
 * Contact details shown to the App Review team.
 * NOTE: phoneNumber/emailAddress are intentionally left blank pending the
 * support-contact decision (docs/APP_STORE.md "Contact" is marked TO FILL IN AT
 * SUBMISSION). The empty strings here are NOT pushed: Step 6 of asc-sync only
 * writes review detail when ALL four contact fields are non-empty (it warns and
 * skips otherwise), so no placeholder reaches ASC.
 */
export const REVIEW_CONTACT = {
    firstName:    'Craig',
    lastName:     'Hughes',
    phoneNumber:  '+1-650-851-4450',
    emailAddress: 'craig@rungie.com',
} as const;

/**
 * Demo account credentials for App Review.
 * null because the app works fully without a login — no account required.
 */
export const REVIEW_DEMO_ACCOUNT = null;

/** Notes for the App Review team. */
export const REVIEW_NOTES = `MCP Connector is a local bridge that exposes Safari browser-automation capabilities to MCP-compatible AI clients (e.g. Claude Code and Claude Desktop) via the Model Context Protocol (MCP) over stdio. It has two parts: a SwiftUI Mac app (which doubles as the MCP server binary) and an embedded Safari Web Extension. When the client spawns the binary as a child process, the binary starts an MCP server. Tool calls flow over stdio → into the Swift MCP server → over a Unix-domain socket to the Safari Web Extension → into Safari's tabs and DOM → back through the same path as a response.

No data is transmitted to any server other than through the user's own AI client. The connector has no network calls, no analytics, no telemetry, and no account system.

How to test it:
1. Install Claude Desktop from https://claude.ai/download (free account sufficient for testing).
2. Launch MCP Connector from /Applications.
3. Click "Connect to Claude" in the app's first-launch window. When the file picker appears, navigate to ~/Library/Application Support/Claude/ and select claude_desktop_config.json. The Status tab should show a green checkmark next to the config path.
4. Open Safari → Settings → Extensions and enable the MCP Connector extension. Ensure at least one tab is open (e.g. https://example.com).
5. Quit and relaunch Claude Desktop so it picks up the new MCP server entry.
6. In Claude Desktop, start a new conversation and type: Take a screenshot of my current Safari tab.
7. Claude returns a screenshot of the visible Safari tab inline in the conversation.

If the Accessibility permission prompt appears during step 7, click Allow. This is required for OS-level mouse and keyboard event synthesis.

The connector also functions as an assistive way to drive Safari entirely by voice or text for users with motor or visual impairments, since all interaction is mediated by natural language through the AI client.

Per-entitlement usage justifications are provided in the App Sandbox Information section of this submission.

The connector is not affiliated with or endorsed by Anthropic, OpenAI, or any other client vendor.`;
