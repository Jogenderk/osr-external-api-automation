import tls from 'node:tls';

/**
 * Behind a corporate TLS-inspecting proxy the proxy's root CA lives in the OS trust store, which Node
 * ignores by default. Merge the system CAs into Node's defaults (Node >= 24.5). On older versions run with
 * NODE_OPTIONS=--use-system-ca or NODE_EXTRA_CA_CERTS=<pem file> instead.
 */
try {
  if (typeof tls.setDefaultCACertificates === 'function' && process.env.API_DISABLE_SYSTEM_CA !== '1') {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  }
} catch {
  /* fall back to Node's bundled CAs */
}
