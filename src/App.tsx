import { StatusBar } from 'expo-status-bar';
import * as Sentry from '@sentry/react-native';
import { useEffect, useState } from 'react';
import {
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import {
  type AudioRecordingController,
  useExpoAudioRecordingController,
} from './audio/audioRecorder';
import { usePendingRecordingRetention } from './audio/usePendingRecordingRetention';
import RecordScreen from './screens/RecordScreen';
import HistoryScreen from './screens/HistoryScreen';
import SettingsScreen from './screens/SettingsScreen';
import TranslateScreen from './screens/TranslateScreen';
import { createAppDependencies, type AppDependencies } from './runtime/appDependencies';

const tabs = ['Transcribe', 'Translate', 'History', 'Settings'] as const;

type AppTab = (typeof tabs)[number];

type AppProps = {
  readonly dependencies?: AppDependencies;
  /** Replaces the device recorder, so tests never open a microphone. */
  readonly recordingController?: AudioRecordingController;
};

export default function App() {
  return (
    <Sentry.ErrorBoundary fallback={<View style={styles.container}>
      <Text accessibilityRole="alert">SayCopy encountered an error. Please restart the app.</Text>
    </View>}>
      <AppShell />
    </Sentry.ErrorBoundary>
  );
}

export function AppShell({
  dependencies: injectedDependencies,
  recordingController: injectedRecordingController,
}: AppProps = {}) {
  const [activeTab, setActiveTab] = useState<AppTab>('Transcribe');
  const [dependencies] = useState(() => injectedDependencies ?? createAppDependencies());
  // One recorder for the whole app: a tab change closes a screen, and a recorder owned by that
  // screen would be released mid-recording before its audio could be kept.
  const deviceRecordingController = useExpoAudioRecordingController();
  const recordingController = injectedRecordingController ?? deviceRecordingController;
  // Retention is the app's job, not a screen's: it must hold on History and Settings too.
  usePendingRecordingRetention(dependencies.pendingRecordingStore);

  useEffect(() => {
    if (activeTab === 'Transcribe') {
      return undefined;
    }

    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setActiveTab('Transcribe');
      return true;
    });

    return () => subscription.remove();
  }, [activeTab]);

  return (
    <SafeAreaProvider>
      <SafeAreaView edges={['top', 'bottom']} style={styles.container} testID="app-top-safe-area">
        <StatusBar style="dark" />
        <KeyboardAvoidingView
          behavior={Platform.select({ android: 'height', ios: 'padding' })}
          style={styles.keyboardAvoidingContainer}
        >
          <View style={styles.content}>
            {renderActiveTab(activeTab, dependencies, recordingController)}
          </View>
          <View accessibilityRole="tablist" style={styles.tabBar}>
            {tabs.map((tab) => (
              <Pressable
                key={tab}
                accessibilityLabel={tab}
                accessibilityRole="tab"
                accessibilityState={{ selected: activeTab === tab }}
                onPress={() => setActiveTab(tab)}
                style={styles.tab}
              >
                <Text
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                  numberOfLines={1}
                  style={[styles.tabLabel, activeTab === tab && styles.tabLabelActive]}
                >
                  {tab}
                </Text>
              </Pressable>
            ))}
          </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function renderActiveTab(
  activeTab: AppTab,
  dependencies: AppDependencies,
  recordingController: AudioRecordingController,
) {
  if (activeTab === 'Transcribe') {
    return (
      <RecordScreen
        historyRepository={dependencies.historyRepository}
        isProviderConfigured={dependencies.isProviderConfigured}
        pendingRecordingStore={dependencies.pendingRecordingStore}
        recordFlowProcessors={dependencies.recordFlowProcessors}
        recordingController={recordingController}
        settingsRepository={dependencies.settingsRepository}
        speechResultInbox={dependencies.speechResultInbox}
      />
    );
  }

  if (activeTab === 'Translate') {
    return (
      <TranslateScreen
        historyRepository={dependencies.historyRepository}
        isProviderConfigured={dependencies.isProviderConfigured}
        pendingRecordingStore={dependencies.pendingRecordingStore}
        recordingController={recordingController}
        settingsRepository={dependencies.settingsRepository}
        speechResultInbox={dependencies.speechResultInbox}
        translateProcessors={dependencies.translateProcessors}
      />
    );
  }

  if (activeTab === 'History') {
    return <HistoryScreen repository={dependencies.historyRepository} />;
  }

  return (
    <SettingsScreen
      settingsRepository={dependencies.settingsRepository}
      tokenStore={dependencies.tokenStore}
    />
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  content: {
    flex: 1,
  },
  keyboardAvoidingContainer: {
    flex: 1,
  },
  tabBar: {
    minHeight: 72,
    borderTopColor: '#E5E7EB',
    borderTopWidth: StyleSheet.hairlineWidth,
    backgroundColor: '#FFFFFF',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingHorizontal: 8,
  },
  tab: {
    alignItems: 'center',
    borderRadius: 10,
    flex: 1,
    minHeight: 44,
    justifyContent: 'center',
  },
  tabLabel: {
    color: '#64748B',
    width: '100%',
    textAlign: 'center',
    fontSize: 14,
    fontWeight: '600',
  },
  tabLabelActive: {
    color: '#111827',
    fontWeight: '800',
  },
});
