import { version as localVersion } from '../../../src-tauri/tauri.conf.json';
import { DOWNLOAD_BASE_URL, REPO } from './links';

/** 一个平台实际已上线的版本。两个平台独立发版，版本号可能暂时不同。 */
export interface PlatformRelease {
  version: string;
  /** 例如「11 月 5 日发布」。没有拿到发布时间时为 null。 */
  released: string | null;
  /** 构建期确认 R2 上存在的安装包直链；确认不了时为 null，页面退回 GitHub 发布页。 */
  installer: string | null;
  /** Windows 便携版直链，规则同 installer；macOS 没有便携版。 */
  portable: string | null;
}

export interface Release {
  /** 两个平台里较新的一个，用于不区分平台的位置。 */
  version: string;
  released: string | null;
  mac: PlatformRelease;
  windows: PlatformRelease;
}

const REQUEST_TIMEOUT = 10_000;

interface Manifest {
  version: string;
  pub_date?: string;
  platforms?: Record<string, { url?: string }>;
}

/**
 * 读 R2 上的更新清单（ADR 0007）。CI 先传完版本目录再传清单，清单在就说明这个版本已上线；
 * 安装包另用 HEAD 确认一次，任何一步不对都返回 null，交给 GitHub 兜底。
 */
async function loadFromR2(
  manifestName: string,
  platform: string,
  files: (version: string) => { installer: string; portable?: string },
): Promise<PlatformRelease | null> {
  try {
    const response = await fetch(`${DOWNLOAD_BASE_URL}/releases/latest/${manifestName}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    if (!response.ok) throw new Error(`R2 返回 ${response.status}`);
    const manifest = (await response.json()) as Manifest;
    const { version } = manifest;
    if (!/^\d+\.\d+\.\d+/.test(version ?? '')) throw new Error(`清单里的版本号不对：${version}`);
    const directory = `${DOWNLOAD_BASE_URL}/releases/v${version}/`;
    if (!manifest.platforms?.[platform]?.url?.startsWith(directory)) {
      throw new Error(`清单里的 ${platform} 没有指向 ${directory}`);
    }

    const names = files(version);
    const [installer, portable] = await Promise.all([
      exists(directory + names.installer),
      names.portable ? exists(directory + names.portable) : null,
    ]);
    if (!installer) throw new Error(`R2 上没有 ${names.installer}`);
    const date = manifest.pub_date ? new Date(manifest.pub_date) : null;
    return {
      version,
      released: date && !Number.isNaN(date.getTime()) ? formatDate(date) : null,
      installer,
      portable,
    };
  } catch (error) {
    console.warn(`读取 R2 上的 ${manifestName} 失败，改用 GitHub Releases：${String(error)}`);
    return null;
  }
}

/** 安装包存在时返回地址本身，否则返回 null。 */
async function exists(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    return response.ok ? url : null;
  } catch {
    return null;
  }
}

let fallback: Promise<PlatformRelease> | undefined;

/** R2 读不到时退回 GitHub 最新 Release，再退回仓库里的版本号；链接都留空，按钮指向发布页。 */
function loadFallback(): Promise<PlatformRelease> {
  fallback ??= (async () => {
    try {
      const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
      if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

      const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
      if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);

      const { tag_name: tag, published_at: publishedAt } = (await response.json()) as {
        tag_name: string;
        published_at: string;
      };
      return {
        version: tag.replace(/^v/, ''),
        released: formatDate(new Date(publishedAt)),
        installer: null,
        portable: null,
      };
    } catch (error) {
      console.warn(`读取最新 Release 失败，改用仓库里的版本号：${String(error)}`);
      return { version: localVersion, released: null, installer: null, portable: null };
    }
  })();
  return fallback;
}

function formatDate(date: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  );
  const year = Number(parts.year) === new Date().getFullYear() ? '' : `${parts.year} 年 `;
  return `${year}${parts.month} 月 ${parts.day} 日发布`;
}

/** 比较 x.y.z 形式的版本号；预发布后缀不参与比较。 */
function newer(a: PlatformRelease, b: PlatformRelease): PlatformRelease {
  const parse = (version: string) => version.split(/[.-]/).slice(0, 3).map(Number);
  const [x, y] = [parse(a.version), parse(b.version)];
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0) ? a : b;
  }
  return a;
}

async function loadRelease(): Promise<Release> {
  const [mac, windows] = await Promise.all([
    loadFromR2('latest.json', 'darwin-aarch64', (v) => ({ installer: `sticker-manager_${v}_aarch64.dmg` })),
    loadFromR2('latest-windows.json', 'windows-x86_64', (v) => ({
      installer: `sticker-manager_${v}_x64-setup.exe`,
      portable: `sticker-manager_${v}_windows-x64-portable.zip`,
    })),
  ]);
  const resolved = {
    mac: mac ?? (await loadFallback()),
    windows: windows ?? (await loadFallback()),
  };
  const latest = newer(resolved.mac, resolved.windows);
  return { version: latest.version, released: latest.released, ...resolved };
}

export const release = await loadRelease();
