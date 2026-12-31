import Constants from 'expo-constants';
import { TurboModuleRegistry, type TurboModule } from 'react-native';

import { reportError } from '../observability/errorReporting';

export type AppBuildInfo = {
  /** Version name of the installed native package, or null when it cannot be read. */
  readonly version: string | null;
  /** iOS CFBundleVersion / Android versionCode of the installed native package. */
  readonly buildNumber: string | null;
  /** Checked-in release-candidate date (YYYY-MM-DD), the same in every build of one commit. */
  readonly versionDate: string | null;
  readonly isPreview: boolean;
};

interface NativeReleaseModule extends TurboModule {
  fetchNativeRelease(): Promise<{ readonly version?: unknown; readonly build?: unknown }>;
}

/**
 * EAS assigns build numbers remotely, so the JavaScript config cannot know them, and
 * expo-constants does not expose the Android versionCode. The Sentry native module that already
 * ships in the app reads both values from the installed package, with or without a DSN.
 */
export async function loadAppBuildInfo(): Promise<AppBuildInfo> {
  let version: string | null = null;
  let buildNumber: string | null = null;
  try {
    const nativeModule = TurboModuleRegistry.get<NativeReleaseModule>('RNSentry');
    if (!nativeModule) throw new Error('Native release module is unavailable.');
    const release = await nativeModule.fetchNativeRelease();
    version = toText(release.version);
    buildNumber = toText(release.build);
    if (!version || !buildNumber) throw new Error('Native release metadata is incomplete.');
  } catch (error) {
    reportError(error, 'settings.loadAppBuildInfo');
  }

  return {
    version,
    buildNumber,
    versionDate: toText(Constants.expoConfig?.extra?.versionDate?.date),
    isPreview: process.env.EXPO_PUBLIC_APP_ENVIRONMENT === 'preview',
  };
}

/** English to match the rest of the interface; UTC so every device shows the same date. */
export function formatVersionDate(versionDate: string | null): string | null {
  if (!versionDate || !/^\d{4}-\d{2}-\d{2}$/.test(versionDate)) return null;
  const date = new Date(`${versionDate}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== versionDate) return null;
  return date.toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
    year: 'numeric',
  });
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
