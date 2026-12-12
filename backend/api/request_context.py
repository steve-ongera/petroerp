"""
Remembers the client IP of the current request so svc.audit() can store it
without every caller having to pass it.

Settings (optional):
    AUDIT_NUM_PROXIES = 0   # default: no reverse proxy, use REMOTE_ADDR
    AUDIT_NUM_PROXIES = 1   # behind ONE proxy (e.g. nginx) that sets X-Forwarded-For

Only raise AUDIT_NUM_PROXIES to the number of proxies you really run. The client
can forge X-Forwarded-For, so the value is read from the right-hand side
(the part your own proxies appended), never from the left.
"""
import contextvars
import ipaddress

from django.conf import settings

_current_ip = contextvars.ContextVar('audit_client_ip', default=None)


def _clean(value):
    """Return a valid IP string or None (also strips a trailing :port from IPv4)."""
    value = (value or '').strip()
    if not value:
        return None
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        pass
    if value.count(':') == 1:                                  # 1.2.3.4:5678
        try:
            return str(ipaddress.ip_address(value.split(':')[0]))
        except ValueError:
            return None
    return None


def client_ip(request):
    remote = _clean(request.META.get('REMOTE_ADDR'))
    hops = int(getattr(settings, 'AUDIT_NUM_PROXIES', 0) or 0)
    if hops > 0:
        parts = [p.strip() for p in request.META.get('HTTP_X_FORWARDED_FOR', '').split(',') if p.strip()]
        if len(parts) >= hops:
            return _clean(parts[-hops]) or remote
    return remote


def current_ip():
    return _current_ip.get()


class AuditRequestMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        token = _current_ip.set(client_ip(request))
        try:
            return self.get_response(request)
        finally:
            _current_ip.reset(token)