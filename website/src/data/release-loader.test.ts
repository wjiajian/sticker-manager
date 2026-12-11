import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReleaseLoader, loadRelease, MAC, VERSION_PATTERN } from './release-loader.ts';

const BASE = 'https://dl.example.com';
const REPO = 'owner/repo';
const GITHUB_LIST = `https://api.github.com/repos/${REPO}/releases?per_page=10`;

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/** 按地址回答的假 fetch，记录每个请求；没有登记的地址返回 404。 */
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; method: string }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    const route = routes[url];
    return route ? route(init) : new Response('', { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
const ok = () => new Response('', { status: 200 });

function manifest(version: string, target: string, file: string) {
  return {
    version,
    pub_date: '2026-11-05T08:00:00Z',
    platforms: { [target]: { signature: 's', url: `${BASE}/releases/v${version}/${file}` } },
  };
}

function options(fetchImpl: typeof fetch, warnings: string[] = []) {
  return { baseUrl: BASE, repo: REPO, localVersion: '0.0.1', fetch: fetchImpl, now: () => 1234, warn: (m: string) => warnings.push(m) };
}

test('R2 manifests are fetched with a cache-busting query', async () => {
  const { impl, calls } = fakeFetch({
    [`${BASE}/releases/latest/latest.json?t=1234`]: json(manifest('1.2.3', 'darwin-aarch64', 'sticker-manager_1.2.3_aarch64.app.tar.gz')),
    [`${BASE}/releases/latest/latest-windows.json?t=1234`]: json(manifest('1.2.2', 'windows-x86_64', 'sticker-manager_1.2.2_x64-setup.exe')),
    [`${BASE}/releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg`]: ok,
    [`${BASE}/releases/v1.2.2/sticker-manager_1.2.2_x64-setup.exe`]: ok,
    [`${BASE}/releases/v1.2.2/sticker-manager_1.2.2_windows-x64-portable.zip`]: ok,
  });
  const release = await loadRelease(options(impl));
  assert.equal(release.version, '1.2.3');
  assert.equal(release.mac.installer, `${BASE}/releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg`);
  assert.equal(release.mac.portable, null);
  assert.equal(release.windows.version, '1.2.2');
  assert.equal(release.windows.portable, `${BASE}/releases/v1.2.2/sticker-manager_1.2.2_windows-x64-portable.zip`);
  assert.match(release.mac.released ?? '', /11 月 5 日发布$/);
  const manifests = calls.filter((c) => c.url.includes('/releases/latest/'));
  assert.deepEqual(manifests.map((c) => c.url).sort(), [
    `${BASE}/releases/latest/latest-windows.json?t=1234`,
    `${BASE}/releases/latest/latest.json?t=1234`,
  ]);
  // 安装包本身不可变，HEAD 不加参数，直接命中边缘缓存。
  assert.ok(calls.filter((c) => c.method === 'HEAD').every((c) => !c.url.includes('?')));
  assert.ok(!calls.some((c) => c.url.startsWith('https://api.github.com')), 'GitHub is not asked when R2 works');
});

test('the cache-busting value defaults to the current time', async () => {
  const { impl, calls } = fakeFetch({});
  const before = Date.now();
  await createReleaseLoader({ baseUrl: BASE, repo: REPO, localVersion: '0.0.1', fetch: impl, warn: () => {} }).fromR2(MAC);
  const stamp = Number(new URL(calls[0].url).searchParams.get('t'));
  assert.ok(stamp >= before && stamp <= Date.now());
});

test('the manifest version must be a whole semantic version', async () => {
  for (const version of ['1.2.3', '1.2.3-beta.1', '0.0.0', '1.2.3-0a', '1.2.3-rc.0', '1.2.3-x-y.1']) {
    assert.ok(VERSION_PATTERN.test(version), version);
  }
  for (const version of ['1.2.3/../x', '1.2.3 ', '1.2', 'v1.2.3', '1.2.3-', '1.2.3+build', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-rc.01', '1.2.3-..', '1.2.3-.1', '1.2.3-1.']) {
    assert.ok(!VERSION_PATTERN.test(version), version);
  }
  const warnings: string[] = [];
  const bad = manifest('1.2.3', 'darwin-aarch64', 'x');
  bad.version = '1.2.3/../../evil';
  const { impl } = fakeFetch({ [`${BASE}/releases/latest/latest.json?t=1234`]: json(bad) });
  const loader = createReleaseLoader(options(impl, warnings));
  const mac = await loader.fromR2(MAC);
  assert.equal(mac, null);
  assert.match(warnings.join('\n'), /版本号不对/);
});

test('GitHub fallback picks the newest release carrying each platform installer', async () => {
  let listed = 0;
  const { impl, calls } = fakeFetch({
    [GITHUB_LIST]: () => {
      listed++;
      return json([
        { tag_name: 'nightly', published_at: '2026-11-25T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'sticker-manager_nightly_aarch64.dmg' }, { name: 'sticker-manager_nightly_x64-setup.exe' }] },
        { tag_name: 'v1.4.0', published_at: '2026-11-20T00:00:00Z', draft: true, prerelease: false, assets: [{ name: 'sticker-manager_1.4.0_aarch64.dmg' }, { name: 'sticker-manager_1.4.0_x64-setup.exe' }] },
        { tag_name: 'v1.3.1-beta.1', published_at: '2026-11-15T00:00:00Z', draft: false, prerelease: true, assets: [{ name: 'sticker-manager_1.3.1-beta.1_aarch64.dmg' }] },
        // 错峰发版：1.3.0 只有 macOS 包，Windows 还停在 1.2.9。
        { tag_name: 'v1.3.0', published_at: '2026-11-10T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'sticker-manager_1.3.0_aarch64.dmg' }, { name: 'latest.json' }] },
        { tag_name: 'v1.2.9', published_at: '2026-11-01T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'sticker-manager_1.2.9_aarch64.dmg' }, { name: 'sticker-manager_1.2.9_x64-setup.exe' }] },
      ])();
    },
  });
  const release = await loadRelease(options(impl));
  assert.equal(release.mac.version, '1.3.0');
  assert.equal(release.windows.version, '1.2.9');
  assert.match(release.mac.released ?? '', /11 月 10 日发布$/);
  assert.match(release.windows.released ?? '', /11 月 1 日发布$/);
  assert.equal(release.mac.installer, null);
  assert.equal(release.windows.portable, null);
  assert.equal(release.version, '1.3.0');
  assert.equal(listed, 1, 'both platforms share one GitHub API request');
  assert.equal(calls.filter((c) => c.url === GITHUB_LIST).length, 1);
});

test('GitHub fallback uses the local version when no release has the installer or the API fails', async () => {
  const empty = fakeFetch({
    [GITHUB_LIST]: json([{ tag_name: 'v1.3.0', published_at: null, draft: false, prerelease: false, assets: [{ name: 'sticker-manager_1.3.0_aarch64.dmg' }] }]),
  });
  const partial = await loadRelease(options(empty.impl));
  assert.equal(partial.mac.version, '1.3.0');
  assert.equal(partial.mac.released, null);
  assert.deepEqual(partial.windows, { version: '0.0.1', released: null, installer: null, portable: null });

  const failing = fakeFetch({ [GITHUB_LIST]: () => new Response('', { status: 403 }) });
  const warnings: string[] = [];
  const release = await loadRelease(options(failing.impl, warnings));
  assert.deepEqual(release.mac, { version: '0.0.1', released: null, installer: null, portable: null });
  assert.deepEqual(release.windows, release.mac);
  assert.equal(failing.calls.filter((c) => c.url === GITHUB_LIST).length, 1);
  assert.match(warnings.join('\n'), /GitHub 返回 403/);
});

test('one platform on R2 and the other from GitHub', async () => {
  const { impl } = fakeFetch({
    [`${BASE}/releases/latest/latest.json?t=1234`]: json(manifest('1.3.0', 'darwin-aarch64', 'sticker-manager_1.3.0_aarch64.app.tar.gz')),
    [`${BASE}/releases/v1.3.0/sticker-manager_1.3.0_aarch64.dmg`]: ok,
    [GITHUB_LIST]: json([
      { tag_name: 'v1.3.0', published_at: '2026-11-10T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'sticker-manager_1.3.0_aarch64.dmg' }] },
      { tag_name: 'v1.2.9', published_at: '2026-11-01T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'sticker-manager_1.2.9_x64-setup.exe' }] },
    ]),
  });
  const release = await loadRelease(options(impl));
  assert.equal(release.mac.installer, `${BASE}/releases/v1.3.0/sticker-manager_1.3.0_aarch64.dmg`);
  assert.equal(release.windows.version, '1.2.9');
  assert.equal(release.windows.installer, null);
});
