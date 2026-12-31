import Constants from 'expo-constants';
import { TurboModuleRegistry } from 'react-native';

import { configureErrorReporting } from '../../observability/errorReporting';
import { formatVersionDate, loadAppBuildInfo } from '../appBuildInfo';

const originalExtra = Constants.expoConfig?.extra;
const originalEnvironment = process.env.EXPO_PUBLIC_APP_ENVIRONMENT;

function mockNativeRelease(fetchNativeRelease: () => Promise<unknown>) {
  return jest
    .spyOn(TurboModuleRegistry, 'get')
    .mockImplementation((name) => (name === 'RNSentry' ? { fetchNativeRelease } : null) as never);
}

function setVersionDate(date: unknown) {
  if (!Constants.expoConfig) throw new Error('Expected the Expo config in tests.');
  Constants.expoConfig.extra = { ...originalExtra, versionDate: { version: '9.8.7', date } };
}

afterEach(() => {
  jest.restoreAllMocks();
  configureErrorReporting(undefined);
  if (Constants.expoConfig) Constants.expoConfig.extra = originalExtra;
  if (originalEnvironment === undefined) delete process.env.EXPO_PUBLIC_APP_ENVIRONMENT;
  else process.env.EXPO_PUBLIC_APP_ENVIRONMENT = originalEnvironment;
});

describe('loadAppBuildInfo', () => {
  it('uses the installed native version and build number, not the JavaScript config', async () => {
    mockNativeRelease(async () => ({ id: 'app', version: '9.8.7', build: '321' }));
    setVersionDate('2026-12-31');
    process.env.EXPO_PUBLIC_APP_ENVIRONMENT = 'preview';

    await expect(loadAppBuildInfo()).resolves.toEqual({
      version: '9.8.7',
      buildNumber: '321',
      versionDate: '2026-12-31',
      isPreview: true,
    });
  });

  it.each([
    ['the module is missing', () => jest.spyOn(TurboModuleRegistry, 'get').mockReturnValue(null)],
    ['the read rejects', () => mockNativeRelease(async () => { throw new Error('private detail'); })],
    ['the metadata is empty', () => mockNativeRelease(async () => ({ version: ' ' }))],
  ])('reports a safe diagnostic and invents nothing when %s', async (_name, arrange) => {
    arrange();
    setVersionDate(undefined);
    const sink = jest.fn();
    configureErrorReporting(sink);
    process.env.EXPO_PUBLIC_APP_ENVIRONMENT = 'production';

    await expect(loadAppBuildInfo()).resolves.toEqual({
      version: null,
      buildNumber: null,
      versionDate: null,
      isPreview: false,
    });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0].message).toBe('settings.loadAppBuildInfo failed (unknown).');
    expect(sink.mock.calls[0][1]).toEqual({
      operation: 'settings.loadAppBuildInfo',
      category: 'unknown',
    });
  });
});

describe('formatVersionDate', () => {
  it('shows the checked-in calendar date in any device time zone', () => {
    expect(formatVersionDate('2026-12-31')).toBe('December 31, 2026');
    expect(formatVersionDate('2027-01-01')).toBe('January 1, 2027');
  });

  it.each([null, '', 'today', '2026-02-30', '2026-13-01', '2026-12-31T10:00:00Z'])(
    'rejects %p',
    (value) => {
      expect(formatVersionDate(value)).toBeNull();
    },
  );
});
