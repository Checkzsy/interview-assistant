from __future__ import annotations

import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.net_info import _is_usable, select_lan_ip  # noqa: E402


def test_wifi_with_gateway_wins_over_virtual_adapters_and_tunnels():
    adapters = [
        {"if_type": 6, "up": True, "has_gateway": False, "addresses": ["192.168.10.1"]},   # VMware
        {"if_type": 6, "up": True, "has_gateway": False, "addresses": ["192.168.183.1"]},  # VMware
        {"if_type": 6, "up": True, "has_gateway": False, "addresses": ["172.29.80.1"]},    # Hyper-V
        {"if_type": 23, "up": True, "has_gateway": True, "addresses": ["100.127.216.9"]},  # Tailscale
        {"if_type": 23, "up": True, "has_gateway": True, "addresses": ["198.18.0.1"]},     # Clash TUN
        {"if_type": 71, "up": True, "has_gateway": True, "addresses": ["192.168.31.99"]},  # WLAN
    ]

    assert select_lan_ip(adapters, "198.18.0.1") == "192.168.31.99"


def test_wifi_is_preferred_over_ethernet_when_both_have_gateways():
    adapters = [
        {"if_type": 6, "up": True, "has_gateway": True, "addresses": ["10.1.2.3"]},
        {"if_type": 71, "up": True, "has_gateway": True, "addresses": ["192.168.31.99"]},
    ]

    assert select_lan_ip(adapters) == "192.168.31.99"


def test_down_adapter_without_gateway_and_link_local_are_ignored():
    adapters = [
        {"if_type": 71, "up": False, "has_gateway": True, "addresses": ["192.168.31.50"]},
        {"if_type": 6, "up": True, "has_gateway": False, "addresses": ["192.168.31.60"]},
        {"if_type": 6, "up": True, "has_gateway": True, "addresses": ["169.254.51.86"]},
        {"if_type": 6, "up": True, "has_gateway": True, "addresses": ["192.168.31.70"]},
    ]

    assert select_lan_ip(adapters) == "192.168.31.70"


def test_tunnel_default_route_falls_back_to_hostname_address():
    adapters = [
        {"if_type": 23, "up": True, "has_gateway": True, "addresses": ["198.18.0.1"]},
    ]

    picked = select_lan_ip(adapters, "198.18.0.1", ("198.18.0.1", "192.168.31.99"))
    assert picked == "192.168.31.99"


def test_default_route_is_used_when_no_adapter_snapshot_is_available():
    assert select_lan_ip([], "192.168.1.20") == "192.168.1.20"


def test_loopback_when_nothing_is_reachable():
    assert select_lan_ip([], "127.0.0.1", ("169.254.1.1",)) == "127.0.0.1"


def test_tunnel_and_cgnat_ranges_are_not_usable():
    assert _is_usable("198.18.0.1") is False
    assert _is_usable("100.127.216.9") is False
    assert _is_usable("127.0.0.1") is False
    assert _is_usable("169.254.51.86") is False
    assert _is_usable("192.168.31.99") is True
