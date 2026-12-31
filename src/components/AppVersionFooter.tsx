import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { formatBuildDate, loadAppBuildInfo, type AppBuildInfo } from '../runtime/appBuildInfo';

export default function AppVersionFooter() {
  const [info, setInfo] = useState<AppBuildInfo | null>(null);

  useEffect(() => {
    let isActive = true;
    void loadAppBuildInfo().then((nextInfo) => {
      if (isActive) setInfo(nextInfo);
    });
    return () => {
      isActive = false;
    };
  }, []);

  if (!info) return null;

  const buildDate = formatBuildDate(info.buildDate);
  const lines = [
    info.version ? `SayCopy version ${info.version}` : 'SayCopy version unavailable',
    `${info.isPreview ? 'Preview build' : 'Build'} ${info.buildNumber ?? 'number unavailable'}`,
    buildDate ? `Build date: ${buildDate} (UTC)` : 'Build date unavailable',
  ];

  return (
    <View
      accessible
      accessibilityLabel={`${lines.join('. ')}.`}
      accessibilityRole="text"
      style={styles.footer}
      testID="app-version-footer"
    >
      {lines.map((line) => (
        <Text key={line} style={styles.text}>
          {line}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  footer: {
    alignItems: 'center',
    gap: 2,
  },
  text: {
    color: '#64748B',
    fontSize: 12,
    textAlign: 'center',
  },
});
