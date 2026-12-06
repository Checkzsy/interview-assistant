"""选择手机可达的局域网 IPv4 地址。

默认路由地址可能落在 VPN/TUN 虚拟网卡上（例如 Clash 的 198.18.0.0/15、
Tailscale 的 100.64.0.0/10），手机与电脑同 WiFi 也访问不到这些地址。
因此优先枚举真实网卡：处于 up、有默认网关、非隧道/环回，并偏好 WiFi。
"""
from __future__ import annotations

import ipaddress
import socket
import sys

# IANA ifType：6=Ethernet，71=IEEE 802.11(WiFi)，23=tunnel，24=loopback
_ETHERNET_IF_TYPES = {6}
_WIFI_IF_TYPES = {71}
_SKIP_IF_TYPES = {23, 24}

_TUNNEL_NETWORKS = (
    ipaddress.IPv4Network("198.18.0.0/15"),  # TUN/VPN 常用基准网段（Clash 等）
    ipaddress.IPv4Network("100.64.0.0/10"),  # CGNAT / Tailscale
)


def _is_usable(ip: str) -> bool:
    try:
        addr = ipaddress.IPv4Address(ip)
    except ValueError:
        return False
    if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast:
        return False
    return not any(addr in network for network in _TUNNEL_NETWORKS)


def _adapter_priority(adapter: dict) -> int:
    if_type = adapter.get("if_type")
    if if_type in _WIFI_IF_TYPES:
        return 0
    if if_type in _ETHERNET_IF_TYPES:
        return 1
    return 2


def select_lan_ip(
    adapters: list[dict],
    default_ip: str = "",
    fallback_ips: tuple[str, ...] = (),
) -> str:
    """从网卡快照里挑一个手机可达地址；纯函数，便于单测。

    每个 adapter 形如 ``{"if_type": 71, "up": True, "has_gateway": True,
    "addresses": ["192.168.31.99"]}``。
    """
    candidates: list[tuple[int, str]] = []
    for adapter in adapters:
        if not adapter.get("up") or adapter.get("if_type") in _SKIP_IF_TYPES:
            continue
        if not adapter.get("has_gateway"):
            continue
        for ip in adapter.get("addresses", []):
            if _is_usable(ip):
                candidates.append((_adapter_priority(adapter), ip))
    if candidates:
        return min(candidates, key=lambda item: item[0])[1]
    if _is_usable(default_ip):
        return default_ip
    for ip in fallback_ips:
        if _is_usable(ip):
            return ip
    return "127.0.0.1"


def _default_route_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            return sock.getsockname()[0]
    except OSError:
        return ""


def _hostname_ips() -> tuple[str, ...]:
    try:
        infos = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except OSError:
        return ()
    return tuple(dict.fromkeys(info[4][0] for info in infos))


def _windows_adapters() -> list[dict]:
    import ctypes
    from ctypes import wintypes

    class SOCKADDR_IN(ctypes.Structure):
        _fields_ = [
            ("sin_family", ctypes.c_short),
            ("sin_port", wintypes.USHORT),
            ("sin_addr", ctypes.c_ubyte * 4),
            ("sin_zero", ctypes.c_char * 8),
        ]

    class SOCKET_ADDRESS(ctypes.Structure):
        _fields_ = [
            ("lpSockaddr", ctypes.c_void_p),
            ("iSockaddrLength", ctypes.c_int),
        ]

    class IP_ADAPTER_UNICAST_ADDRESS(ctypes.Structure):
        pass

    IP_ADAPTER_UNICAST_ADDRESS._fields_ = [
        ("Length", wintypes.ULONG),
        ("Flags", wintypes.DWORD),
        ("Next", ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS)),
        ("Address", SOCKET_ADDRESS),
    ]

    class IP_ADAPTER_ADDRESSES(ctypes.Structure):
        pass

    # 只声明到 FirstGatewayAddress 为止的字段；后续字段与选择逻辑无关。
    IP_ADAPTER_ADDRESSES._fields_ = [
        ("Length", wintypes.ULONG),
        ("IfIndex", wintypes.DWORD),
        ("Next", ctypes.POINTER(IP_ADAPTER_ADDRESSES)),
        ("AdapterName", ctypes.c_char_p),
        ("FirstUnicastAddress", ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS)),
        ("FirstAnycastAddress", ctypes.c_void_p),
        ("FirstMulticastAddress", ctypes.c_void_p),
        ("FirstDnsServerAddress", ctypes.c_void_p),
        ("DnsSuffix", wintypes.LPWSTR),
        ("Description", wintypes.LPWSTR),
        ("FriendlyName", wintypes.LPWSTR),
        ("PhysicalAddress", ctypes.c_ubyte * 8),
        ("PhysicalAddressLength", wintypes.ULONG),
        ("Flags", wintypes.ULONG),
        ("Mtu", wintypes.ULONG),
        ("IfType", wintypes.ULONG),
        ("OperStatus", wintypes.ULONG),
        ("Ipv6IfIndex", wintypes.ULONG),
        ("ZoneIndices", wintypes.ULONG * 16),
        ("FirstPrefix", ctypes.c_void_p),
        ("TransmitLinkSpeed", ctypes.c_ulonglong),
        ("ReceiveLinkSpeed", ctypes.c_ulonglong),
        ("FirstWinsServerAddress", ctypes.c_void_p),
        ("FirstGatewayAddress", ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS)),
    ]

    # GAA_FLAG_SKIP_ANYCAST | SKIP_MULTICAST | SKIP_DNS_SERVER | INCLUDE_GATEWAYS
    flags = 0x0002 | 0x0004 | 0x0008 | 0x0080
    size = wintypes.ULONG(15000)
    buffer = ctypes.create_string_buffer(size.value)
    result = ctypes.windll.iphlpapi.GetAdaptersAddresses(
        socket.AF_INET, flags, None, buffer, ctypes.byref(size)
    )
    if result == 111:  # ERROR_BUFFER_OVERFLOW
        buffer = ctypes.create_string_buffer(size.value)
        result = ctypes.windll.iphlpapi.GetAdaptersAddresses(
            socket.AF_INET, flags, None, buffer, ctypes.byref(size)
        )
    if result != 0:
        return []

    adapters: list[dict] = []
    current = ctypes.cast(buffer, ctypes.POINTER(IP_ADAPTER_ADDRESSES))
    while current:
        item = current.contents
        addresses: list[str] = []
        unicast = item.FirstUnicastAddress
        while unicast:
            sockaddr = unicast.contents.Address
            if sockaddr.lpSockaddr and sockaddr.iSockaddrLength >= 16:
                sockaddr_in = ctypes.cast(sockaddr.lpSockaddr, ctypes.POINTER(SOCKADDR_IN)).contents
                addresses.append(".".join(str(part) for part in sockaddr_in.sin_addr))
            unicast = unicast.contents.Next
        adapters.append({
            "if_type": int(item.IfType),
            "up": int(item.OperStatus) == 1,  # IfOperStatusUp
            "has_gateway": bool(item.FirstGatewayAddress),
            "addresses": addresses,
        })
        current = item.Next
    return adapters


def resolve_lan_ip() -> str:
    default_ip = _default_route_ip()
    adapters = _windows_adapters() if sys.platform == "win32" else []
    return select_lan_ip(adapters, default_ip, _hostname_ips())
