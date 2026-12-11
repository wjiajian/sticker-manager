// 构建期解析两个平台已上线的版本（ADR 0007）。网络请求和配置都由调用方注入，
// 这个文件不 import 别的模块，单测可以直接用 Node 运行，不访问真实网络。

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

export interface LoaderOptions {
  /** R2 公开地址，不带结尾斜杠。 */
  baseUrl: string;
  /** GitHub 仓库，形如 owner/name。 */
  repo: string;
  /** R2 和 GitHub 都读不到时用的版本号（仓库里 tauri.conf.json 的）。 */
  localVersion: string;
  githubToken?: string;
  fetch?: typeof fetch;
  /** 生成清单地址的缓存破坏参数，默认取当前时间。 */
  now?: () => number;
  timeoutMs?: number;
  warn?: (message: string) => void;
}

interface Manifest {
  version?: string;
  pub_date?: string;
  platforms?: Record<string, { url?: string }>;
}

interface GitHubRelease {
  tag_name: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
  assets?: { name: string }[];
}

interface Platform {
  manifest: string;
  target: string;
  files: (version: string) => { installer: string; portable?: string };
  /** GitHub Release 附件里本平台安装包的文件名结尾。 */
  githubInstaller: string;
}

export const MAC: Platform = {
  manifest: 'latest.json',
  target: 'darwin-aarch64',
  files: (v) => ({ installer: `sticker-manager_${v}_aarch64.dmg` }),
  githubInstaller: '_aarch64.dmg',
};

export const WINDOWS: Platform = {
  manifest: 'latest-windows.json',
  target: 'windows-x86_64',
  files: (v) => ({
    installer: `sticker-manager_${v}_x64-setup.exe`,
    portable: `sticker-manager_${v}_windows-x64-portable.zip`,
  }),
  githubInstaller: '_x64-setup.exe',
};

/** 与 .github/scripts/r2-upload.mjs 的版本号规则一致，整串匹配。 */
export const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

const REQUEST_TIMEOUT = 10_000;

export function createReleaseLoader(options: LoaderOptions) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const signal = () => AbortSignal.timeout(timeoutMs);

  /** 安装包存在时返回地址本身，否则返回 null。 */
  async function exists(url: string): Promise<string | null> {
    try {
      const response = await fetchImpl(url, { method: 'HEAD', signal: signal() });
      return response.ok ? url : null;
    } catch {
      return null;
    }
  }

  /**
   * 读 R2 上的更新清单。CI 先传完版本目录再传清单，清单在就说明这个版本已上线；
   * 安装包另用 HEAD 确认一次，任何一步不对都返回 null，交给 GitHub 兜底。
   * 清单在 Cloudflare 边缘缓存 60 秒，发版后立即触发的构建要绕过缓存，否则会把旧版本写进静态页。
   */
  async function fromR2(platform: Platform): Promise<PlatformRelease | null> {
    try {
      const response = await fetchImpl(`${options.baseUrl}/releases/latest/${platform.manifest}?t=${now()}`, {
        signal: signal(),
      });
      if (!response.ok) throw new Error(`R2 返回 ${response.status}`);
      const manifest = (await response.json()) as Manifest;
      const { version } = manifest;
      if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
        throw new Error(`清单里的版本号不对：${version}`);
      }
      const directory = `${options.baseUrl}/releases/v${version}/`;
      if (!manifest.platforms?.[platform.target]?.url?.startsWith(directory)) {
        throw new Error(`清单里的 ${platform.target} 没有指向 ${directory}`);
      }

      const names = platform.files(version);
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
      warn(`读取 R2 上的 ${platform.manifest} 失败，改用 GitHub Releases：${String(error)}`);
      return null;
    }
  }

  // 两个平台共用一次 GitHub API 请求，失败时也只试一次。
  let githubReleases: Promise<GitHubRelease[] | null> | undefined;
  function listGitHubReleases(): Promise<GitHubRelease[] | null> {
    githubReleases ??= (async () => {
      try {
        const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
        if (options.githubToken) headers.Authorization = `Bearer ${options.githubToken}`;
        const response = await fetchImpl(`https://api.github.com/repos/${options.repo}/releases?per_page=10`, {
          headers,
          signal: signal(),
        });
        if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);
        const releases = (await response.json()) as unknown;
        if (!Array.isArray(releases)) throw new Error('GitHub 返回的不是 Release 列表');
        return releases as GitHubRelease[];
      } catch (error) {
        warn(`读取 GitHub Releases 失败，改用仓库里的版本号：${String(error)}`);
        return null;
      }
    })();
    return githubReleases;
  }

  /**
   * R2 读不到时，取最近的正式 Release 里第一个带本平台安装包的；双平台错峰发版时，
   * 最新的 Release 可能还没有这个平台的安装包。再不行退回仓库里的版本号。链接都留空，按钮指向发布页。
   */
  async function fromGitHub(platform: Platform): Promise<PlatformRelease> {
    const releases = await listGitHubReleases();
    const match = releases?.find(
      (release) =>
        !release.draft &&
        !release.prerelease &&
        VERSION_PATTERN.test(release.tag_name.replace(/^v/, '')) &&
        release.assets?.some((asset) => asset.name.endsWith(platform.githubInstaller)),
    );
    if (!match) {
      if (releases) warn(`最近的 GitHub Releases 里没有 ${platform.githubInstaller}，改用仓库里的版本号`);
      return { version: options.localVersion, released: null, installer: null, portable: null };
    }
    const date = match.published_at ? new Date(match.published_at) : null;
    return {
      version: match.tag_name.replace(/^v/, ''),
      released: date && !Number.isNaN(date.getTime()) ? formatDate(date) : null,
      installer: null,
      portable: null,
    };
  }

  async function load(): Promise<Release> {
    const [mac, windows] = await Promise.all(
      [MAC, WINDOWS].map(async (platform) => (await fromR2(platform)) ?? (await fromGitHub(platform))),
    );
    const latest = newer(mac, windows);
    return { version: latest.version, released: latest.released, mac, windows };
  }

  return { fromR2, fromGitHub, load };
}

export function loadRelease(options: LoaderOptions): Promise<Release> {
  return createReleaseLoader(options).load();
}

export function formatDate(date: Date): string {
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
export function newer(a: PlatformRelease, b: PlatformRelease): PlatformRelease {
  const parse = (version: string) => version.split(/[.-]/).slice(0, 3).map(Number);
  const [x, y] = [parse(a.version), parse(b.version)];
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0) ? a : b;
  }
  return a;
}
