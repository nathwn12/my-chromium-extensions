/* eslint-disable */

interface TabNormalizerSharedApi {
  DEFAULT_GAIN_DB: number;
  DEFAULT_TARGET_LUFS: number;
  MIN_TARGET_LUFS: number;
  MAX_TARGET_LUFS: number;
  DEFAULT_CEILING_DB: number;
  MIN_CEILING_DB: number;
  MAX_CEILING_DB: number;
  clampGainDb: (value: unknown) => number;
  clampTargetLufs: (value: unknown, fallback?: unknown) => number;
  clampCeilingDb: (value: unknown, fallback?: unknown) => number;
  defaultTargetLufsForSite: (hostnameOrSiteKey: string) => number;
  getDefaultTargetLufs: (hostnameOrSiteKey: string) => number;
  extractHostname: (url: string) => string;
  getSiteKey: (hostname: string) => string;
  getLegacySiteKey: (hostname: string) => string;
  migrateSiteSettings: (
    siteSettings: Record<string, unknown>,
    activeSites: Record<string, boolean>
  ) => Record<string, unknown>;
  getSiteConfig: (
    siteSettings: Record<string, unknown>,
    activeSites: Record<string, boolean>,
    hostnameOrSiteKey: string
  ) => { siteKey: string; enabled: boolean; gainDb: number; targetLufs: number; ceilingDb: number };
  getContentAction: (state: {
    enabled: boolean;
    injected: boolean;
    hookAlive: boolean;
    seen?: boolean;
  }) => string;
  getPopupIndicator: (state: {
    enabled: boolean;
    hookAlive: boolean;
    hookActive: boolean;
    lastError: string;
  }) => string;
  SITE_KEY_PREFIX: string;
  GLOBAL_DEFAULT_KEY: string;
  normalizeGlobalDefault: (value: unknown) => boolean;
  getEffectiveSiteEnabled: (record: { enabled: boolean } | null, globalDefaultEnabled: unknown) => boolean;
  getSiteEffectiveEnabled: (record: { enabled: boolean } | null, globalDefaultEnabled: unknown, hostnameOrSiteKey?: string, ancestorExcluded?: boolean) => boolean;
  siteStorageKey: (siteKey: string) => string;
  wwwAliasStorageKey: (siteKey: string) => string;
  legacySiteStorageKey: (siteKey: string) => string;
  isSiteStorageKey: (key: string) => boolean;
  siteKeyFromStorageKey: (key: string) => string;
  normalizeSiteRecord: (value: unknown, hostnameOrSiteKey?: string) => { siteKey?: string; enabled: boolean; gainDb: number; targetLufs: number; ceilingDb: number; seq: number; mirror: boolean; excluded: boolean; seen: boolean };
  migrateLegacyToRecord: (
    siteSettings: Record<string, unknown>,
    activeSites: Record<string, unknown>,
    siteToggles: Record<string, unknown>,
    hostnameOrSiteKey: string
  ) => { enabled: boolean; gainDb: number; targetLufs: number; ceilingDb: number; seq: number; mirror: boolean; excluded: boolean; seen: boolean } | null;
  hostMatchesSiteKey: (hostname: string, siteKey: string) => boolean;
  isHostExcluded: (hostname: string, excludedKeys: string[] | null | undefined) => boolean;
  ancestorSiteKeys: (hostname: string) => string[];
  siteExcludeMatchPattern: (siteKey: string) => string;
  siteExcludeMatchPatterns: (siteKeys: string[]) => string[];
  siteHostMatchPattern: (siteKey: string) => string;
  siteHostMatchPatterns: (siteKeys: string[]) => string[];
  hostMatchPatternForHostname: (hostname: string) => string;
  hostPermissionOriginsForSite: (siteKey: string) => string[];
  GLOBAL_HOST_PERMISSION_ORIGINS: string[];
  SITE_FAMILIES: Array<{ key: string; members: string[]; defaultExcluded?: string[]; defaultTargetLufs: number }>;
  getSiteFamily: (hostnameOrSiteKey: string) => { key: string; members: string[]; defaultExcluded: string[]; defaultTargetLufs: number } | null;
  siteFamilyStorageKeys: (hostnameOrSiteKey: string) => string[];
  isSiteFamilyDefaultExcluded: (hostnameOrSiteKey: string) => boolean;
  siteFamilyDefaultExcludedHosts: (enabledSiteKeys: string[], options?: { globalDefault?: boolean }) => string[];

}

interface Window {
  TabNormalizerShared: TabNormalizerSharedApi;
  __tabNormalizerContentScriptV5: { reinject: () => void };
  __tabNormalizerHookV5: { revive: () => void };
  webkitAudioContext?: typeof AudioContext;
}

interface AudioNode {
  __tnConnect?: boolean;
}

interface AudioContextConstructor {
  __tnPatched?: boolean;
}

interface OfflineAudioContextConstructor {
  __tnPatched?: boolean;
}

interface AudioContext {
  __tnMediaSource?: boolean;
}

interface HTMLMediaElement {
  __tnPlay?: boolean;
  __tnWebAudio?: boolean;
  __tnAttached?: boolean;
  __tnSource?: AudioNode;
  __tnSuspendReason?: string;
  __tnUnprocessedReason?: string;
}


declare function importScripts(...urls: string[]): void;
