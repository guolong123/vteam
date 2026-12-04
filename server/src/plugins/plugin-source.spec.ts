import { BadRequestException } from '@nestjs/common';
import {
  normalizeGitPluginSpec,
  normalizeNpmPluginSpec,
  normalizePluginSource,
} from './plugin-source';
import { PLUGIN_ERRORS } from './plugins.constants';

function expectInvalid(fn: () => unknown): void {
  try {
    fn();
    throw new Error('expected invalid source');
  } catch (err) {
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: PLUGIN_ERRORS.PLUGIN_SOURCE_INVALID,
    });
  }
}

describe('plugin source normalization', () => {
  it.each([
    'opencode-acme-plugin',
    'opencode-acme-plugin@1.2.3',
    'opencode-acme-plugin@latest',
    'opencode-acme-plugin@^1.2.0',
    'opencode-acme-plugin@>=1.2.0 <2',
    '@acme/opencode-plugin',
    '@acme/opencode-plugin@~1.2.0',
  ])('accepts npm spec %s', (spec) => {
    expect(normalizeNpmPluginSpec(spec)).toBe(spec);
  });

  it.each([
    '',
    'https://example.com/plugin.tgz',
    'file:./plugin',
    'npm:other@1.0.0',
    '@acme/plugin@>=1.0.0::alias',
    '../plugin',
    'demo@1.2.3,',
    'demo@latest next',
    'demo@1.2.3\n--foo',
    'demo.',
  ])('rejects npm spec %s', (spec) => {
    expectInvalid(() => normalizeNpmPluginSpec(spec));
  });

  it.each([
    'github:acme/plugin',
    'github:acme/plugin#main',
    'github:acme/plugins#main::path:packages/plugin',
    'git+https://github.com/acme/plugin.git#v1.2.0',
    'git+ssh://git@github.com/acme/plugin.git#main',
    'ssh://git@gitlab.example.com/acme/plugin.git',
    'git+https://192.168.1.2/acme/plugin.git',
  ])('accepts git spec %s', (spec) => {
    expect(normalizeGitPluginSpec(spec)).toBe(spec);
  });

  it('normalizes GitHub HTTPS and SCP-like SSH forms', () => {
    expect(
      normalizeGitPluginSpec('https://github.com/acme/plugin.git#main'),
    ).toBe('github:acme/plugin.git#main');
    expect(normalizeGitPluginSpec('git@github.com:acme/plugin.git#main')).toBe(
      'git+ssh://git@github.com/acme/plugin.git#main',
    );
  });

  it.each([
    'file:///tmp/plugin',
    'http://github.com/acme/plugin.git',
    'git+https://localhost/acme/plugin.git',
    'git+https://127.0.0.1/acme/plugin.git',
    'git+https://127.1/acme/plugin.git',
    'git+https://localhost./acme/plugin.git',
    'git+https://0.0.0.0/acme/plugin.git',
    'git+https://[::1]/acme/plugin.git',
    'git+https://[::ffff:127.0.0.1]/acme/plugin.git',
    'git+https://169.254.169.254/acme/plugin.git',
    'git+https://example.com',
    'git+https://user:token@github.com/acme/plugin.git',
    'git+https://github.com/acme/plugin.git?token=secret',
    'github:acme/plugin?token=secret',
    'github:acme/../plugin',
  ])('rejects unsafe git spec %s', (spec) => {
    expectInvalid(() => normalizeGitPluginSpec(spec));
  });

  it('file source must not carry sourceSpec', () => {
    expect(normalizePluginSource('file')).toEqual({
      sourceType: 'file',
      sourceSpec: null,
    });
    expectInvalid(() => normalizePluginSource('file', './plugin.ts'));
  });
});
