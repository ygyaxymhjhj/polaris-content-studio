'use strict';
// Service-scoped OpenRouter, WikiFX, and Buffer transport. Other destinations stay unchanged.
// CommonJS by design: this file is installed as a systemd runtime shim, not bundled by Next.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ProxyAgent } = require('/opt/polaris-content-studio/app/node_modules/undici');
const proxyUrl = process.env.OPENROUTER_HTTP_PROXY;
const extraHosts = (process.env.POLARIS_PROXY_HOSTS || '')
  .split(/[\s,]+/)
  .map((host) => host.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
  .filter(Boolean);

if (proxyUrl) {
  const originalFetch = globalThis.fetch;
  const dispatcher = new ProxyAgent(proxyUrl);
  globalThis.fetch = function polarisProxyFetch(input, init) {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    let useProxy = false;
    try {
      const url = new URL(rawUrl);
      const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
      const validHttp = ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
      const isWikiFX = validHttp
        && (hostname === 'wikifx.com' || hostname.endsWith('.wikifx.com') || hostname === 'wikifxtips.com' || hostname.endsWith('.wikifxtips.com'));
      const isBuffer = url.protocol === 'https:' && !url.username && !url.password
        && (hostname === 'api.buffer.com' || hostname === 'uploads.buffer.com' || hostname === 'buffer-media-uploads.s3.amazonaws.com');
      const isExtra = validHttp && extraHosts.some((allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`));
      useProxy = url.origin === 'https://openrouter.ai' || isWikiFX || isBuffer || isExtra;
    } catch {}
    return originalFetch.call(this, input, useProxy ? { ...init, dispatcher } : init);
  };
}
