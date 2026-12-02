"""N8 Transport 1.0 – 🔐 verschlüsselte Verbindungen zwischen den N8-Systemen (gleich in allen Repositorys).

Alle Verbindungen eines N8-Systems zu einem anderen N8-System (Portal-Feed und Push zum N8-Portal, Impressum & Datenschutz
und News-Ticker vom Portal …) laufen über diese Datei:

* **nur HTTPS** – ``check_url()`` lehnt ``http://`` ab. Ausnahme: dieser Rechner selbst (localhost, 127.0.0.1, ::1); mit
  ``lan=True`` auch Adressen im eigenen Netz (192.168.…, 10.…, fd00::/8 …) für N8 Hotspot und N8 Gateway, die nur im LAN laufen.
  Mit ``strict=False`` (Schalter „Nur verschlüsselte N8-Verbindungen“ aus) ist ``http://`` wieder erlaubt – als bewusster,
  sichtbarer Notbehelf, nie stillschweigend.
* **Zertifikat wird geprüft** – ``context()``: Hostname und Zertifikatskette (System-CA), mindestens TLS 1.2.
* **keine Herabstufung** – eine Weiterleitung von ``https://`` auf ``http://`` wird abgelehnt (``open()``).
* **eingehend** – ``request_is_secure()``: kam eine Anfrage über HTTPS (direkt oder über einen Reverse-Proxy, der
  ``X-Forwarded-Proto: https`` setzt) oder von diesem Rechner?

Die Nutzdaten der N8-Verbindungen mit Geheimnis (Portal-Feed: ``n8feed.py``) sind zusätzlich Ende-zu-Ende mit dem
Sync-Schlüssel verschlüsselt – HTTPS schützt dort zusätzlich die Metadaten (Adresse, Zeitpunkt, Größe).

    from . import n8_transport as tr
    url = tr.check_url("https://www.example.org/api/portal/ticker")     # TransportError, wenn unverschlüsselt
    with tr.open(urllib.request.Request(url), timeout=8) as r: ...       # HTTPS mit Zertifikatsprüfung, ohne Herabstufung

Nur Standardbibliothek.
"""
from __future__ import annotations

import ipaddress
import ssl
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional

VERSION = "1.0.0"
MIN_TLS = ssl.TLSVersion.TLSv1_2
_LOCAL_NAMES = ("localhost", "localhost.localdomain", "ip6-localhost")


class TransportError(ValueError):
    """Text is shown to the admin."""


def _ip(host: str):
    try:
        return ipaddress.ip_address((host or "").strip("[]").split("%")[0])
    except ValueError:
        return None


def is_loopback(host: str) -> bool:
    """This machine itself: localhost, 127.0.0.0/8, ::1 (also as IPv4-mapped address)."""
    h = (host or "").strip().lower().rstrip(".")
    if h in _LOCAL_NAMES:
        return True
    a = _ip(h)
    if a is not None and getattr(a, "ipv4_mapped", None):
        a = a.ipv4_mapped
    return bool(a is not None and a.is_loopback)


def is_lan(host: str) -> bool:
    """An address of the own network (literal IP only – a name could point anywhere): private, link-local or loopback."""
    a = _ip(host)
    if a is not None and getattr(a, "ipv4_mapped", None):
        a = a.ipv4_mapped
    return bool(a is not None and (a.is_private or a.is_loopback or a.is_link_local))


def check_url(url: Any, *, strict: bool = True, lan: bool = False) -> str:
    """The address, if it may be used for an N8 connection – else TransportError with a readable reason.
    https:// always; http:// only to this machine (with ``lan`` also to the own network) or with ``strict=False``."""
    u = str(url or "").strip()
    try:
        p = urllib.parse.urlsplit(u)
        host = p.hostname or ""
        p.port                                            # noqa: B018 – raises on a broken port
    except ValueError:
        raise TransportError("Die Adresse ist ungültig.") from None
    if p.scheme not in ("https", "http") or not host or p.username or p.password:
        raise TransportError("Die Adresse muss mit https:// beginnen.")
    if p.scheme == "http" and strict and not is_loopback(host) and not (lan and is_lan(host)):
        raise TransportError(f"Unverschlüsselte Verbindung abgelehnt: {host} nur über https:// "
                             "(oder „Nur verschlüsselte N8-Verbindungen“ ausschalten).")
    return u


def is_encrypted(url: Any) -> bool:
    """True for https://, and for http:// to this machine (the data never leaves it)."""
    try:
        p = urllib.parse.urlsplit(str(url or "").strip())
        return p.scheme == "https" or (p.scheme == "http" and is_loopback(p.hostname or ""))
    except ValueError:
        return False


def context() -> ssl.SSLContext:
    """TLS for N8 connections: certificate chain and host name are checked (system CAs), at least TLS 1.2."""
    ctx = ssl.create_default_context()
    ctx.minimum_version = MIN_TLS
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx


class _NoDowngrade(urllib.request.HTTPRedirectHandler):
    """Follow redirects only to https:// (or within this machine) – never from https:// down to http://."""
    def __init__(self, strict: bool = True, lan: bool = False) -> None:
        super().__init__()
        self.strict, self.lan = strict, lan

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old = urllib.parse.urlsplit(req.full_url).scheme
        new = urllib.parse.urlsplit(newurl).scheme
        if old == "https" and new != "https":
            raise urllib.error.HTTPError(newurl, code, "Weiterleitung von https:// auf http:// abgelehnt", headers, fp)
        try:
            check_url(newurl, strict=self.strict, lan=self.lan)
        except TransportError as e:
            raise urllib.error.HTTPError(newurl, code, str(e), headers, fp) from None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open(req: Any, timeout: float = 10, *, strict: bool = True, lan: bool = False,  # noqa: A001 – like urllib.request.urlopen
         ctx: Optional[ssl.SSLContext] = None):
    """``urllib.request.urlopen`` for N8 connections: address checked, certificate checked, no downgrade on redirects."""
    url = req.full_url if isinstance(req, urllib.request.Request) else str(req)
    check_url(url, strict=strict, lan=lan)
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx or context()), _NoDowngrade(strict, lan))
    return opener.open(req, timeout=timeout)


def request_is_secure(scheme: str, client_host: str, headers: Any) -> bool:
    """Incoming request: over HTTPS (directly or through a reverse proxy that says so) or from this machine without a proxy."""
    if scheme == "https":
        return True
    get = (lambda k: headers.get(k)) if headers is not None else (lambda k: None)
    if str(get("x-forwarded-proto") or "").split(",")[0].strip().lower() == "https":
        return True
    proxied = any(get(h) for h in ("x-forwarded-for", "x-real-ip", "forwarded", "via"))
    return is_loopback(client_host) and not proxied
