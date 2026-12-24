import { describe, expect, it, vi } from 'vitest';

describe('canonical replacement flags', () => {
  it('defaults every new canonical flag to false', async () => {
    const config = await import('../config.js');
    expect(config.AWS_REPLACEMENTS_SHADOW_ENABLED).toBe(false);
    expect(config.AWS_REPLACEMENTS_CANONICAL_ENABLED).toBe(false);
    expect(config.AWS_REMINDERS_CANONICAL_READ_ENABLED).toBe(false);
    expect(config.AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED).toBe(false);
  });

  it('defaults the recruiting mirror push flag to false', async () => {
    const config = await import('../config.js');
    expect(config.AWS_RECRUITING_MIRROR_ENABLED).toBe(false);
  });

  it('defaults the canonical interview slots flag to false', async () => {
    const config = await import('../config.js');
    expect(config.AWS_RECRUITING_SLOTS_ENABLED).toBe(false);
  });

  it('defaults the recruiter commands flag to false', async () => {
    const config = await import('../config.js');
    expect(config.AWS_RECRUITING_COMMANDS_ENABLED).toBe(false);
  });
});

describe('support person threads flag', () => {
  // Старі тікети лишаються робочими, доки власник не ввімкне прапорець у формі деплою.
  it('defaults SUPPORT_THREADS_ENABLED to false', async () => {
    const config = await import('../config.js');
    expect(config.SUPPORT_THREADS_ENABLED).toBe(false);
  });

  it('reads SUPPORT_THREADS_ENABLED=true', async () => {
    const previous = process.env.SUPPORT_THREADS_ENABLED;
    process.env.SUPPORT_THREADS_ENABLED = 'true';
    vi.resetModules();
    try {
      const config = await import('../config.js');
      expect(config.SUPPORT_THREADS_ENABLED).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SUPPORT_THREADS_ENABLED;
      else process.env.SUPPORT_THREADS_ENABLED = previous;
      vi.resetModules();
    }
  });
});

describe('FINANCE_DDS_TARGET derived from the deploy flag', () => {
  // The deploy form can only carry booleans, so production sets
  // AWS_DDS_API_WRITE_ENABLED and the string target is derived here. A fresh
  // module registry per case: config parses process.env once at import.
  const loadTarget = async (env: Record<string, string | undefined>) => {
    const previous = { ...process.env };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
    try {
      const config = await import('../config.js');
      return config.FINANCE_DDS_TARGET;
    } finally {
      process.env = previous;
      vi.resetModules();
    }
  };

  it('writes only to the sheet when the flag is unset', async () => {
    await expect(
      loadTarget({ AWS_DDS_API_WRITE_ENABLED: undefined, FINANCE_DDS_TARGET: undefined })
    ).resolves.toBe('sheets');
  });

  it('writes only to the sheet when the flag is off', async () => {
    await expect(
      loadTarget({ AWS_DDS_API_WRITE_ENABLED: 'false', FINANCE_DDS_TARGET: undefined })
    ).resolves.toBe('sheets');
  });

  // `both`, not `api`: the sheet stays live so the two paths can be compared on
  // real data during the parallel week.
  it('writes to both the sheet and the webapp when the flag is on', async () => {
    await expect(
      loadTarget({ AWS_DDS_API_WRITE_ENABLED: 'true', FINANCE_DDS_TARGET: undefined })
    ).resolves.toBe('both');
  });

  it('lets an explicit target win, for local runs and tests', async () => {
    await expect(
      loadTarget({ AWS_DDS_API_WRITE_ENABLED: 'false', FINANCE_DDS_TARGET: 'api' })
    ).resolves.toBe('api');
  });
});

// The rest of the flag chain — start-hook export, and the deploy script's
// default/validate/set_env trio — is asserted by
// `scripts/aws/check-production-deploy-contract.mjs`, which owns the whole
// production deploy contract and now runs in CI. Duplicating it here would
// mean two places to update for one rule.

describe('TRAINING_MINIAPP_BASE_URL', () => {
  const load = async (value: string | undefined) => {
    const previous = { ...process.env };
    if (value === undefined) delete process.env.TRAINING_MINIAPP_BASE_URL;
    else process.env.TRAINING_MINIAPP_BASE_URL = value;
    vi.resetModules();
    try {
      const config = await import('../config.js');
      return config.TRAINING_MINIAPP_BASE_URL;
    } finally {
      process.env = previous;
      vi.resetModules();
    }
  };

  it('treats an empty string as not set', async () => {
    expect(await load('')).toBeUndefined();
  });

  it('accepts an https URL', async () => {
    expect(await load('https://app.example.com')).toBe('https://app.example.com');
  });

  it('rejects an http URL', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(load('http://app.example.com')).rejects.toThrow();
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});

describe('seeker (Talent Radar) flag', () => {
  const load = async (env: Record<string, string | undefined>) => {
    const previous = { ...process.env };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
    try {
      return await import('../config.js');
    } finally {
      process.env = previous;
      vi.resetModules();
    }
  };

  it('is off by default', async () => {
    const config = await load({ AWS_SEEKER_ENABLED: undefined });
    expect(config.SEEKER_ENABLED).toBe(false);
  });

  it('treats an empty string as false', async () => {
    const config = await load({ AWS_SEEKER_ENABLED: '' });
    expect(config.SEEKER_ENABLED).toBe(false);
  });

  it('reads AWS_SEEKER_ENABLED=true', async () => {
    const config = await load({ AWS_SEEKER_ENABLED: 'true' });
    expect(config.SEEKER_ENABLED).toBe(true);
  });

  it('does not throw on load without the reader session', async () => {
    const config = await load({
      AWS_SEEKER_ENABLED: 'true',
      SEEKER_TG_SESSION: undefined,
      SEEKER_TG_API_ID: '',
      SEEKER_CHAT_ID: '',
    });
    expect(config.SEEKER_CONFIG.tgSession).toBeUndefined();
    expect(config.SEEKER_CONFIG.bedrockModel).toBe('eu.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(config.SEEKER_CONFIG.bedrockRegion).toBe('eu-north-1');
  });

  it('does not throw on a malformed SEEKER_TG_API_ID (checked in seeker-main)', async () => {
    const config = await load({ AWS_SEEKER_ENABLED: 'true', SEEKER_TG_API_ID: 'abc' });
    expect(config.SEEKER_CONFIG.tgApiId).toBe('abc');
  });
});

describe('HR chat intake', () => {
  const ON = {
    AWS_HR_INTAKE_ENABLED: 'true',
    HR_BUSINESS_TELEGRAM_ID: '900',
    BUSINESS_DATA_SOURCE: 'aws',
    AWS_BUSINESS_API_URL: 'https://api.example',
    AWS_BUSINESS_API_TOKEN: 't'.repeat(32),
  };
  const load = async (env: Record<string, string>) => {
    const previous = { ...process.env };
    Object.assign(process.env, env);
    vi.resetModules();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = await import('../config.js');
      const warned = warn.mock.calls.flat().join(' ');
      return { enabled: config.HR_INTAKE_ENABLED, id: config.HR_BUSINESS_TELEGRAM_ID, warned };
    } finally {
      warn.mockRestore();
      process.env = previous;
      vi.resetModules();
    }
  };

  it('is off by default', async () => {
    expect(await load({})).toMatchObject({ enabled: false, id: undefined });
  });

  it('needs the flag, the id and the webapp', async () => {
    expect(await load(ON)).toMatchObject({ enabled: true, id: 900 });
    expect(await load({ ...ON, AWS_HR_INTAKE_ENABLED: 'false' })).toMatchObject({ enabled: false, id: 900 });
    expect(await load({ ...ON, BUSINESS_DATA_SOURCE: 'google' })).toMatchObject({ enabled: false });
  });

  it.each(['', '@hr_nick', '-100123', '0'])('id %j: the bot starts, intake is off and the log says why', async (id) => {
    const { enabled, warned } = await load({ ...ON, HR_BUSINESS_TELEGRAM_ID: id });
    expect(enabled).toBe(false);
    expect(warned).toContain('HR_BUSINESS_TELEGRAM_ID');
    if (id.length > 1) expect(warned).not.toContain(id);
  });
});
