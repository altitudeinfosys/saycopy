import { render, screen } from '@testing-library/react-native';

import { loadAppBuildInfo } from '../../runtime/appBuildInfo';
import AppVersionFooter from '../AppVersionFooter';

jest.mock('../../runtime/appBuildInfo', () => ({
  ...jest.requireActual('../../runtime/appBuildInfo'),
  loadAppBuildInfo: jest.fn(),
}));

const mockLoadAppBuildInfo = jest.mocked(loadAppBuildInfo);

describe('AppVersionFooter', () => {
  it('labels a preview build and keeps version, build number and date separate', async () => {
    mockLoadAppBuildInfo.mockResolvedValue({
      version: '1.1.2',
      buildNumber: '16',
      versionDate: '2026-12-31',
      isPreview: true,
    });
    render(<AppVersionFooter />);

    expect(await screen.findByText('SayCopy version 1.1.2')).toBeTruthy();
    expect(screen.getByText('Preview build 16')).toBeTruthy();
    expect(screen.getByText('Version date: December 31, 2026')).toBeTruthy();
    expect(
      screen.getByLabelText(
        'SayCopy version 1.1.2. Preview build 16. Version date: December 31, 2026.',
      ),
    ).toBeTruthy();
  });

  it('does not call a production build a preview', async () => {
    mockLoadAppBuildInfo.mockResolvedValue({
      version: '1.1.2',
      buildNumber: '17',
      versionDate: '2026-12-31',
      isPreview: false,
    });
    render(<AppVersionFooter />);

    expect(await screen.findByText('Build 17')).toBeTruthy();
    expect(screen.queryByText(/preview/i)).toBeNull();
  });

  it('says what is unavailable instead of guessing', async () => {
    mockLoadAppBuildInfo.mockResolvedValue({
      version: null,
      buildNumber: null,
      versionDate: null,
      isPreview: false,
    });
    render(<AppVersionFooter />);

    expect(await screen.findByText('SayCopy version unavailable')).toBeTruthy();
    expect(screen.getByText('Build number unavailable')).toBeTruthy();
    expect(screen.getByText('Version date unavailable')).toBeTruthy();
  });
});
