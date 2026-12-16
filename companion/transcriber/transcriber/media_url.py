"""URL admission and media identity for the transcribe funnel.

The service hands whatever URL it accepts to yt-dlp, which resolves
page URLs, embedded players, and direct media files alike.  What this
module decides is which URLs are allowed in at all, and what stable key
identifies the media behind one.

SECURITY (the honest statement, mirrored in docs/THREAT_MODEL.md): this
is a loopback service that shells out to yt-dlp, so admitting arbitrary
user-designated URLs creates a blind-SSRF surface.  The gate below is
best-effort — it resolves the hostname and refuses non-global addresses,
but yt-dlp re-resolves DNS and follows redirects itself, so rebinding is
NOT closed.  What bounds the residual risk: the service binds loopback
only, CORS admits browser-extension origins only, an optional shared
token guards every non-/health endpoint, responses never reach a third
party, and the URL is always one the user personally chose to transcribe.
Resolved addresses that embed a v4 address (NAT64 ``64:ff9b::/96`` and
IPv4-mapped ``::ffff:0:0/96``) are decoded and the same is_global test
is applied to the embedded address, not just the outer one.

This module never imports heavy dependencies — server.py imports it.
"""

import hashlib
import ipaddress
import re
import socket
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
}
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
_PATH_PREFIXES = ("/shorts/", "/live/", "/embed/")

# Query parameters that identify a REFERRAL, not the media.  Stripped
# for key purposes only — the URL handed to yt-dlp is never rewritten.
_TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "fbclid", "gclid", "msclkid", "mc_cid", "mc_eid",
    "si", "ref", "ref_src", "ref_url", "source",
}

# RFC 6052 NAT64 well-known prefix.  ipaddress.IPv6Address.is_global
# does NOT decode this — it only inspects the outer /128 — so a
# hostname whose AAAA record lives in this block can smuggle an
# arbitrary embedded IPv4 address (e.g. 169.254.169.254, the
# cloud-metadata address) past the outer-address check.
_NAT64_PREFIX = ipaddress.ip_network("64:ff9b::/96")


def _safe_parse(url):
    """Parse ``url``, returning None instead of raising on bad input.

    ``urlparse()`` itself raises ``ValueError`` for malformed IPv6 host
    literals (e.g. an unterminated ``[``), and the ``.port`` property
    raises lazily, on access, for a non-numeric or out-of-range port —
    so a parse is not actually "safe" until ``.port`` has been touched
    too.  Every public function in this module routes through here so
    malformed input is handled identically everywhere, rather than
    each call site guarding (or not) on its own.
    """
    try:
        parsed = urlparse(str(url or "").strip())
        parsed.port
    except ValueError:
        return None
    return parsed


def youtube_video_id(url: str) -> "str | None":
    """The YouTube video id for ``url``, or None when it is not one."""
    parsed = _safe_parse(url)
    if parsed is None:
        return None
    host = (parsed.hostname or "").lower()
    if host not in _YOUTUBE_HOSTS:
        return None
    if host == "youtu.be":
        video_id = parsed.path.lstrip("/").split("/")[0]
    elif parsed.path == "/watch":
        video_id = dict(parse_qsl(parsed.query)).get("v", "")
    else:
        video_id = ""
        for prefix in _PATH_PREFIXES:
            if parsed.path.startswith(prefix):
                video_id = parsed.path[len(prefix):].split("/")[0]
                break
    return video_id if _VIDEO_ID_RE.match(video_id) else None


def _embedded_ipv4(ip):
    """The IPv4 address embedded in ``ip``, or None.

    Covers the RFC 6052 NAT64 well-known prefix explicitly (Python's
    ``ipaddress`` does not decode it).  IPv4-mapped addresses
    (``::ffff:0:0/96``) are already handled by
    ``IPv6Address.is_global`` itself via ``ipv4_mapped``, so they are
    not special-cased here — this only fills the NAT64 gap.
    """
    if isinstance(ip, ipaddress.IPv6Address) and ip in _NAT64_PREFIX:
        return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
    return None


def _addresses_are_global(host: str, resolver) -> bool:
    """True when EVERY address ``host`` resolves to is global unicast."""
    try:
        infos = resolver(host, 443, 0, socket.SOCK_STREAM)
    except Exception:
        raise ValueError(f"could not resolve {host!r}")
    addresses = [info[4][0] for info in infos if info and len(info) >= 5 and info[4]]
    if not addresses:
        raise ValueError(f"could not resolve {host!r}")
    for addr in addresses:
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            return False
        # is_global is False for private, loopback, link-local,
        # reserved, and multicast ranges — exactly the deny set.
        if not ip.is_global:
            return False
        embedded = _embedded_ipv4(ip)
        if embedded is not None and not embedded.is_global:
            return False
    return True


def validate_media_url(url: str, resolver=socket.getaddrinfo) -> str:
    """Return the URL to hand yt-dlp, or raise ValueError.

    ``resolver`` is injectable so tests never touch the network.
    """
    candidate = str(url or "").strip()
    if not candidate:
        raise ValueError("no URL given")
    parsed = _safe_parse(candidate)
    if parsed is None:
        raise ValueError("that does not look like a URL")
    if parsed.scheme != "https":
        raise ValueError("only https:// media URLs are supported")
    if parsed.username or parsed.password:
        raise ValueError("URLs with embedded credentials are not accepted")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("that URL has no host")
    if not _addresses_are_global(host, resolver):
        raise ValueError(
            f"{host} resolves to a private or loopback address; "
            "only public media URLs are accepted"
        )
    return candidate


def media_key_for(url: str) -> str:
    """A stable identity for the media behind ``url``.

    YouTube keeps its BARE video id — the extension's existing
    ``xray:transcribe:job:<videoId>`` records and this server's dedupe
    must not fork when the funnel widens.  Everything else hashes a
    normalized form: lowercase scheme+host, default port and fragment
    dropped, tracking parameters removed, remaining parameters sorted.
    Deliberately UNDER-normalized otherwise — merging two distinct
    episodes into one job is worse than running two jobs.

    Never raises: this key is computed before (and independent of)
    admission, so a malformed URL still needs a usable — if
    unnormalized — key.  On unparseable input this falls back to
    hashing the raw trimmed string.
    """
    video_id = youtube_video_id(url)
    if video_id:
        return video_id
    raw = str(url or "").strip()
    parsed = _safe_parse(raw)
    if parsed is None:
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
        return f"u_{digest[:16]}"
    host = (parsed.hostname or "").lower()
    if parsed.port and not ((parsed.scheme == "https" and parsed.port == 443)
                            or (parsed.scheme == "http" and parsed.port == 80)):
        host = f"{host}:{parsed.port}"
    params = sorted(
        (k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k.lower() not in _TRACKING_PARAMS
    )
    normalized = urlunparse((
        parsed.scheme.lower(), host, parsed.path, parsed.params,
        urlencode(params), "",
    ))
    digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    return f"u_{digest[:16]}"


def cookies_allowed_for(url: str, allowed_hosts: str) -> bool:
    """May the configured cookie file be used when fetching ``url``?

    THE COOKIE JAR IS A CREDENTIAL.  ``TRANSCRIBER_COOKIES_FILE`` is
    normally a full browser cookie export, and yt-dlp sends whatever
    cookies match the host it fetches.  That was safe while YouTube was
    the only admissible host; once any host is admissible, an unscoped
    jar would hand the user's session cookies to whatever URL they
    pasted — including one chosen for them by a page they were reading.

    So cookies are opt-in PER HOST, defaulting to the YouTube hosts:
    identical behavior to before the funnel widened.  Exact hostname
    match only — a named ``example.com`` must never authorize
    ``evil.example.com``.

    Fails closed: a URL this module cannot even parse gets no cookies,
    never an exception — the caller should not need to guard this call.
    """
    parsed = _safe_parse(url)
    if parsed is None:
        return False
    host = (parsed.hostname or "").lower()
    if not host:
        return False
    allowed = {
        h.strip().lower()
        for h in str(allowed_hosts or "").split(",")
        if h.strip()
    }
    return host in allowed


_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _classify_ip(ip) -> str:
    """Classify one IP address (unwrapping NAT64 / IPv4-mapped) as one of:
    'loopback', 'private', 'global', or 'forbidden' (link-local, metadata,
    multicast, unspecified, reserved)."""
    target = ip
    embedded = _embedded_ipv4(ip)
    if embedded is not None:
        target = embedded
    elif isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        target = ip.ipv4_mapped
    if target.is_link_local or target.is_multicast or target.is_unspecified:
        return "forbidden"
    if target.is_loopback:
        return "loopback"
    if target.is_global:
        return "global"
    if target.is_private:
        return "private"
    return "forbidden"


def validate_blossom_url(
    url: str,
    *,
    allow_lan: bool = False,
    resolver=None,
) -> str:
    """Validate and normalize a user-configured Blossom server base URL.

    Security contract (docs/BLOSSOM_ARCHIVING_KICKOFF.md §7, THREAT_MODEL B14):
    - Embedded credentials are always refused.
    - Link-local / cloud metadata (169.254.0.0/16, fe80::/10), multicast,
      and unspecified addresses are ALWAYS refused (even with allow_lan).
    - Loopback (127.0.0.1, localhost, [::1]) permits http:// and https://
      out of the box for local self-hosted Blossom servers.
    - Private LAN (RFC1918 / *.local) requires allow_lan=True (opt-in via
      TRANSCRIBER_ALLOW_LAN_BLOSSOM=1); permits http:// or https://.
    - Public/global hosts require https:// (never cleartext http://).
    """
    candidate = str(url or "").strip()
    if not candidate:
        raise ValueError("no Blossom server URL given")
    parsed = _safe_parse(candidate)
    if parsed is None:
        raise ValueError("Blossom server URL is not valid")
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError("Blossom server URL must use https:// (or http:// for loopback)")
    if parsed.username or parsed.password:
        raise ValueError("Blossom server URLs with embedded credentials are not accepted")
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        raise ValueError("Blossom server URL has no host")

    # Determine address classes for every resolved IP.
    classes = set()
    if host in _LOOPBACK_HOSTS:
        classes.add("loopback")
    else:
        try:
            literal_ip = ipaddress.ip_address(host)
        except ValueError:
            literal_ip = None
        if literal_ip is not None:
            classes.add(_classify_ip(literal_ip))
        else:
            port = parsed.port or (443 if scheme == "https" else 80)
            resolve_fn = resolver or socket.getaddrinfo
            try:
                infos = resolve_fn(host, port, 0, socket.SOCK_STREAM)
            except Exception:
                raise ValueError(f"could not resolve Blossom host {host!r}")
            addresses = [
                info[4][0] for info in infos if info and len(info) >= 5 and info[4]
            ]
            if not addresses:
                raise ValueError(f"could not resolve Blossom host {host!r}")
            for addr in addresses:
                try:
                    ip = ipaddress.ip_address(addr)
                except ValueError:
                    classes.add("forbidden")
                    continue
                classes.add(_classify_ip(ip))

    if "forbidden" in classes or not classes:
        raise ValueError(
            f"Blossom host {host} resolves to a forbidden address (link-local/metadata/reserved)"
        )
    if classes == {"loopback"}:
        pass  # http:// or https:// both allowed for local self-hosted Blossom
    elif "private" in classes or host.endswith(".local"):
        if not allow_lan:
            raise ValueError(
                f"Blossom host {host} is on a private LAN; set TRANSCRIBER_ALLOW_LAN_BLOSSOM=1 "
                "on the companion to allow LAN Blossom servers"
            )
    else:
        # Global public host — require TLS.
        if scheme != "https":
            raise ValueError(
                f"public Blossom server {host} must use https:// (cleartext http:// is allowed only for loopback/LAN)"
            )

    # Normalize: strip query, fragment, and trailing slash on path.
    clean_path = parsed.path.rstrip("/")
    netloc = parsed.netloc
    return urlunparse((scheme, netloc, clean_path, "", "", ""))
