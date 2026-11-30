import { BadRequestException } from '@nestjs/common';
import { isIP } from 'node:net';
import { validRange } from 'semver';
import {
  PLUGIN_ERRORS,
  PLUGIN_SOURCE_TYPES,
  type PluginSourceType,
} from './plugins.constants';

const NPM_NAME_RE =
  /^(?:@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?\/)?[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const NPM_DIST_TAG_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

function invalidSource(message: string): never {
  throw new BadRequestException({
    code: PLUGIN_ERRORS.PLUGIN_SOURCE_INVALID,
    message,
  });
}

function assertNoProtocol(spec: string): void {
  if (/^(?:file|npm|http|https|git|git\+file):/i.test(spec)) {
    invalidSource(
      'npm 来源只能填写包名/版本范围，不能填写 URL、本地路径或 alias',
    );
  }
  if (spec.includes('::')) {
    invalidSource('npm 来源不支持 npm alias');
  }
}

/** 校验并规范化 OpenCode `plugin add` 接收的 npm package spec。 */
export function normalizeNpmPluginSpec(input: string): string {
  const spec = input.trim();
  if (!spec) invalidSource('npm 插件包名不能为空');
  if (/[\0\r\n]/.test(spec)) invalidSource('npm 来源不能包含控制字符');
  assertNoProtocol(spec);

  const versionAt = spec.lastIndexOf('@');
  const name = versionAt > 0 ? spec.slice(0, versionAt) : spec;
  const version = versionAt > 0 ? spec.slice(versionAt + 1) : '';
  if (!NPM_NAME_RE.test(name)) {
    invalidSource(`npm 包名不合法：${name}`);
  }
  if (versionAt > 0) {
    const validTag = NPM_DIST_TAG_RE.test(version);
    const validSemverRange = validRange(version) !== null;
    if (
      !version ||
      version.startsWith('-') ||
      (!validTag && !validSemverRange)
    ) {
      invalidSource(`npm 版本/tag/范围不合法：${version}`);
    }
  }
  return spec;
}

function isBlockedGitHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^\d+(?:\.\d+){0,3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 127 || (a === 169 && b === 254)) return true;
  }
  if (isIP(host) === 4) {
    const [a, b, c, d] = host.split('.').map(Number);
    // 仅封回环、未指定地址与 link-local/云元数据；企业内网 Git 仍兼容。
    return (
      a === 0 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 255 && b === 255 && c === 255 && d === 255)
    );
  }
  if (isIP(host) === 6) {
    if (host === '::' || host === '::1' || host.startsWith('fe80:'))
      return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const a = high >> 8;
      const b = high & 0xff;
      return a === 0 || a === 127 || (a === 169 && b === 254);
    }
  }
  return false;
}

/** 校验并规范化 OpenCode Git package spec；普通 GitHub URL 转成 github: 快捷格式。 */
export function normalizeGitPluginSpec(input: string): string {
  let spec = input.trim();
  if (!spec) invalidSource('Git 插件仓库不能为空');
  if (/[\0\r\n]/.test(spec)) invalidSource('Git 来源不能包含控制字符');
  if (/^(?:file|git\+file):/i.test(spec)) {
    invalidSource('Git 插件不允许使用本地 file: 仓库');
  }

  // git@github.com:owner/repo.git -> git+ssh://git@github.com/owner/repo.git
  if (/^git@github\.com:/i.test(spec)) {
    spec = spec.replace(/^git@github\.com:/i, 'git+ssh://git@github.com/');
  }

  // https://github.com/owner/repo.git[#ref] -> github:owner/repo[#ref]
  if (/^https:\/\/github\.com\//i.test(spec)) {
    spec = spec.replace(/^https:\/\/github\.com\//i, 'github:');
  }

  if (/^github:/i.test(spec)) {
    const target = spec.slice('github:'.length);
    if (!/^[^/\s?#]+\/[^#\s?]+(?:#.*)?$/.test(target)) {
      invalidSource(
        'github: 来源需包含 owner/repository，且不能携带 query 参数',
      );
    }
    const repoPath = target.split('#', 1)[0];
    if (repoPath.split('/').some((part) => part === '.' || part === '..')) {
      invalidSource('github: 来源不能包含 . 或 .. 路径段');
    }
    return spec;
  }

  if (/^https:\/\//i.test(spec)) {
    spec = `git+${spec}`;
  }

  if (!/^(?:git\+https|git\+ssh|ssh):\/\//i.test(spec)) {
    invalidSource('Git 插件仅支持 github:、HTTPS 或 SSH 仓库地址');
  }

  let url: URL;
  try {
    url = new URL(spec);
  } catch {
    invalidSource('Git 插件仓库地址不合法');
  }
  if (!url.hostname || isBlockedGitHost(url.hostname)) {
    invalidSource('Git 插件不允许指向回环或 link-local 地址');
  }
  if (url.search) {
    invalidSource('Git 插件地址不能携带 query 参数');
  }
  if (url.pathname.split('/').filter(Boolean).length < 2) {
    invalidSource('Git 插件地址需包含 owner/repository 仓库路径');
  }
  const sshGitUser =
    (url.protocol === 'git+ssh:' || url.protocol === 'ssh:') &&
    url.username === 'git';
  if (url.password || (url.username && !sshGitUser)) {
    invalidSource(
      'Git 插件地址不能内嵌账号或令牌，请使用 Worker 已配置的 Git 凭据',
    );
  }
  return spec;
}

/** 按来源类型校验并返回可持久化/下发 worker 的规范值。 */
export function normalizePluginSource(
  sourceType: PluginSourceType,
  sourceSpec?: string,
): { sourceType: PluginSourceType; sourceSpec: string | null } {
  if (!PLUGIN_SOURCE_TYPES.includes(sourceType)) {
    invalidSource(`不支持的插件来源：${String(sourceType)}`);
  }
  if (sourceType === 'file') {
    if (sourceSpec && sourceSpec.trim()) {
      invalidSource('文件来源不需要 sourceSpec');
    }
    return { sourceType, sourceSpec: null };
  }
  return {
    sourceType,
    sourceSpec:
      sourceType === 'npm'
        ? normalizeNpmPluginSpec(sourceSpec ?? '')
        : normalizeGitPluginSpec(sourceSpec ?? ''),
  };
}
