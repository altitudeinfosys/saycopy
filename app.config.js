module.exports = ({ config }) => {
  // EAS secret variables are available on the worker, not during local config resolution.
  const isBuild = process.env.EAS_BUILD === 'true';
  const required = ['EXPO_PUBLIC_SENTRY_DSN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'SENTRY_AUTH_TOKEN'];
  if (isBuild && required.some((name) => !process.env[name])) {
    throw new Error('EAS builds require SayCopy Sentry reporting and source-map configuration.');
  }
  // Embedded in the binary's app.config during the native build and fixed from then on. Local
  // builds get no date rather than one that would change with every config evaluation.
  const buildDate = isBuild ? new Date().toISOString().slice(0, 10) : undefined;
  return {
    ...config,
    extra: { ...config.extra, ...(buildDate ? { buildDate } : {}) },
    plugins: [
      ...config.plugins.filter((plugin) => plugin !== '@sentry/react-native'),
      ['@sentry/react-native/expo', {
        organization: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        url: 'https://sentry.io/',
      }],
    ],
  };
};
