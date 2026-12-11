import { version as localVersion } from '../../../src-tauri/tauri.conf.json';
import { DOWNLOAD_BASE_URL, REPO } from './links';
import { loadRelease } from './release-loader';

export type { PlatformRelease, Release } from './release-loader';

/** 构建期读取两个平台已上线的版本，解析规则见 release-loader.ts。 */
export const release = await loadRelease({
  baseUrl: DOWNLOAD_BASE_URL,
  repo: REPO,
  localVersion,
  githubToken: process.env.GITHUB_TOKEN,
});
