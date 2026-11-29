import path from 'node:path';

const env = process.env;
export const config = {
  port: Number(env.PORT || 3000),
  databaseUrl: env.DATABASE_URL,
  dataDir: env.DATA_DIR || path.resolve('data'),
  publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
  sitePassword: env.SITE_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || env.SITE_PASSWORD || 'dev-secret',
  jobConcurrency: Number(env.JOB_CONCURRENCY || 4),
  // Language models (Anthropic)
  anthropicKey: env.ANTHROPIC_API_KEY,
  llmModel: env.LLM_MODEL || 'claude-opus-5-5',
  researchModel: env.RESEARCH_MODEL || env.LLM_MODEL || 'claude-opus-5-5',
  // Audio providers
  minimaxKey: env.MINIMAX_API_KEY,
  minimaxBase: env.MINIMAX_BASE_URL || 'https://api.minimax.io',
  fishKey: env.FISH_AUDIO_API_KEY,
  elevenKey: env.ELEVENLABS_API_KEY,
  falKey: env.FAL_KEY,
  mozartKey: env.MOZART_API_KEY,
  // Email
  resendKey: env.RESEND_API_KEY,
  smtpUrl: env.SMTP_URL,               // smtps://user:pass@smtp.gmail.com:465
  mailFrom: env.MAIL_FROM || 'Playwright <onboarding@resend.dev>',
  defaultEmail: env.DEFAULT_EMAIL || '',
  // Test hook: replace every outside provider with synthetic audio/text
  fakeProviders: env.FAKE_PROVIDERS === '1',
};

export function providerStatus() {
  return {
    anthropic: !!config.anthropicKey || config.fakeProviders,
    minimax: !!config.minimaxKey || config.fakeProviders,
    fish: !!config.fishKey,
    elevenlabs: !!config.elevenKey,
    fal: !!config.falKey || config.fakeProviders,
    mozart: !!config.mozartKey,
    email: !!(config.resendKey || config.smtpUrl),
  };
}
