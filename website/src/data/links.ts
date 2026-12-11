export const REPO = 'wjiajian/sticker-manager';
export const REPO_URL = `https://github.com/${REPO}`;
export const RELEASES_URL = `${REPO_URL}/releases/latest`;
/**
 * 安装包与更新清单的主分发地址（Cloudflare R2，见 ADR 0007），构建时可用环境变量 R2_PUBLIC_BASE_URL 覆盖。
 * 这个文件也可能被浏览器端脚本引用，所以先确认 process 存在。
 */
export const DOWNLOAD_BASE_URL = (
  (typeof process !== 'undefined' && process.env.R2_PUBLIC_BASE_URL) ||
  'https://dl.wjiajian.dpdns.org'
).replace(/\/+$/, '');
export const ISSUES_URL = `${REPO_URL}/issues`;
export const CHANGELOG_URL = `${REPO_URL}/blob/main/CHANGELOG.md`;
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
export const STICKER_PACK_URL = 'https://github.com/anka-afk/deepseek-fanart-meme-pack';

/** 站内路径，带上 GitHub Pages 的子路径。 */
export function sitePath(path = ''): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return `${base}/${path.replace(/^\//, '')}`;
}
