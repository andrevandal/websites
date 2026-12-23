// Known exploit-probe path patterns seen scanning image proxies and CMS
// backends (dotfile secrets, VCS metadata, WordPress/phpMyAdmin/Spring Boot
// probes, PHP shells). This app has no legitimate use for any of these —
// matches short-circuit before source resolution and count as an abuse
// strike against the client. Any path ending in .php is a probe here: no
// image source is served by PHP, and scanners spray random shell names
// (k.php, 0.php, admin.php...) that no fixed list can keep up with.
//
// Deliberately NOT included: /.well-known/* — that's benign discoverability
// (e.g. Chrome DevTools auto-probing com.chrome.devtools.json), not an
// attack, so it stays on the normal 404 path with no strike recorded.
const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.svn(?:\/|$)/i,
  /(?:^|\/)\.hg(?:\/|$)/i,
  // .env plus its variants (.env.production, .env.local, .env-backup). The
  // lookahead lets image filenames like .env.png through.
  /(?:^|\/)\.env(?![^/]*\.(?:png|jpe?g|webp|avif|gif|svg)$)(?:[.-][\w.-]*)?(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.docker(?:\/|$)/i,
  /(?:^|\/)\.vscode(?:\/|$)/i,
  /(?:^|\/)\.idea(?:\/|$)/i,
  /(?:^|\/)\.ds_store$/i,
  /(?:^|\/)wp-(?:admin|includes|login|content)(?:\/|$|\.php)/i,
  /(?:^|\/)actuator(?:\/|$)/i,
  /(?:^|\/)phpmyadmin(?:\/|$)/i,
  /(?:^|\/)cgi-bin(?:\/|$)/i,
  /(?:^|\/)(?:key|config|credentials|firebase)\.json$/i,
  /(?:^|\/)id_rsa(?:\.pub)?$/i,
  /(?:^|\/)wlwmanifest\.xml$/i,
  /\.php\d?$/i,
]

const isBlockedPath = (path: string): boolean =>
  BLOCKED_PATH_PATTERNS.some(pattern => pattern.test(path))

export { isBlockedPath }
