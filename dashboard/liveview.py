"""
🧩 Live view (1.28.0): the Live tab as blocks in a grid – after the N8-HotSpot dashboard and the
"Funk-Ansicht" of the N8 Client.

The view is a grid of 12 columns × 24 rows that always fills the browser window. Every device class
(desktop, tablet, phone upright, phone sideways) has its own arrangement; the admin sets them in
Admin → 🎨 Darstellung → 🧩 Live-Ansicht. Ready-made templates per class, the first one is the default.

Stored in the settings database as ``live.layout``::

    {"desktop": {"stations": [0, 0, 3, 24], "radio": [3, 0, 6, 14], …}, "tablet": {…}}

[x, y, w, h] in grid cells. A class that is missing uses its default template.
Nothing here knows about HTTP or the database; dashboard/settings.py and server.py use it.
"""
from __future__ import annotations

import copy
import json
from typing import Any, Dict, List, Optional, Tuple

COLS = 12
ROWS = 24

# (id, name, note)
CLASSES: List[Tuple[str, str, str]] = [
    ("desktop", "Desktop", "Wide windows from 1200 pixels"),
    ("tablet", "Tablet", "Tablets and narrow windows"),
    ("portrait", "Phone upright", "Phones held upright"),
    ("landscape", "Phone sideways", "Phones held sideways"),
]
CLASS_IDS = tuple(c[0] for c in CLASSES)

# id, name, note, icon, colour (previews and edit mode), min width, min height
BLOCKS: List[Dict[str, Any]] = [
    {"id": "radio", "name": "Radio", "icon": "📻", "color": "#5ac8fa", "min_w": 4, "min_h": 8,
     "note": "Display with the calls running now, LEDs, last heard and today's figures – like the N8-HotSpot"},
    {"id": "viz", "name": "Display", "icon": "📊", "color": "#64d2ff", "min_w": 3, "min_h": 5,
     "note": "Waterfall, activity, talkgroups today or last calls"},
    {"id": "stations", "name": "Stations", "icon": "👥", "color": "#ffd60a", "min_w": 3, "min_h": 6,
     "note": "Who was heard – with talkgroup chips and a filter local / network"},
    {"id": "linked", "name": "Connected", "icon": "📡", "color": "#30d158", "min_w": 3, "min_h": 6,
     "note": "Connected stations in order: bridges, repeaters, hotspots, apps"},
    {"id": "events", "name": "Events", "icon": "💬", "color": "#66d4a0", "min_w": 3, "min_h": 6,
     "note": "Every call as a bubble, plus systems that connect or drop"},
    {"id": "heard", "name": "Last heard", "icon": "🕘", "color": "#8e8cf8", "min_w": 4, "min_h": 5,
     "note": "The table with radio ID, callsign, source, time slot and destination"},
    {"id": "systems", "name": "Connected systems", "icon": "🔌", "color": "#bf5af2", "min_w": 4, "min_h": 6,
     "note": "Repeaters, hotspots, apps, OpenBridge trunks and links with their time slots"},
    {"id": "kpis", "name": "Key figures", "icon": "📈", "color": "#ff9f0a", "min_w": 4, "min_h": 2,
     "note": "Connections, running calls, calls and airtime today, OpenBridge, FreeRadioID"},
    {"id": "log", "name": "Server log", "icon": "📜", "color": "#ff6b61", "min_w": 3, "min_h": 4,
     "note": "Raw events of the DMR server"},
]
BLOCK_IDS = tuple(b["id"] for b in BLOCKS)
_BY_ID = {b["id"]: b for b in BLOCKS}

SKINS: List[Tuple[str, str, str]] = [
    ("n8", "N8 Night", "Glass look of the N8 portals, cyan display"),
    ("amber", "Amber LCD", "Classic radio with an orange lit display and segment digits"),
    ("green", "Green LCD", "Handheld with a green backlit display – like in the 90s"),
    ("oled", "OLED black", "Modern digital radio: deep black display, razor-sharp text"),
    ("field", "Field olive", "Rugged field radio: olive housing, phosphor display with scan lines"),
    ("arctic", "Arctic white", "Light housing and blue-grey display"),
    ("nixie", "Tube & wood", "Nostalgia: walnut housing and orange glowing display"),
]
VIZ: List[Tuple[str, str, str]] = [
    ("fall", "Waterfall", "Both time slots over the last two minutes – local magenta, network red"),
    ("curve", "Activity", "Calls running at the same time over the last five minutes"),
    ("tgs", "Talkgroups today", "The busiest talkgroups of the day by airtime"),
    ("recent", "Last calls", "Duration of the last calls – local and network in their colours"),
]


def _p(pid: str, name: str, note: str, blocks: Dict[str, List[int]]) -> Dict[str, Any]:
    return {"id": pid, "name": name, "note": note, "layout": blocks}


PRESETS: Dict[str, List[Dict[str, Any]]] = {
    "desktop": [
        _p("standard", "Hotspot", "Stations · radio with display · connected stations – like the N8-HotSpot",
           {"stations": [0, 0, 3, 24], "radio": [3, 0, 6, 14], "viz": [3, 14, 6, 10], "linked": [9, 0, 3, 24]}),
        _p("control", "Control room", "Key figures on top, then stations, radio, systems and connected stations",
           {"kpis": [0, 0, 12, 3], "stations": [0, 3, 3, 21], "radio": [3, 3, 6, 11], "systems": [3, 14, 6, 10],
            "linked": [9, 3, 3, 21]}),
        _p("cockpit", "Cockpit", "Big radio and display, connected stations on the right",
           {"radio": [0, 0, 8, 13], "viz": [0, 13, 8, 11], "linked": [8, 0, 4, 24]}),
        _p("systems", "Systems", "Radio and last heard on the left, all connected systems on the right",
           {"radio": [0, 0, 5, 12], "heard": [0, 12, 5, 12], "systems": [5, 0, 7, 24]}),
        _p("classic", "Classic", "Like before 1.28: key figures, last heard and connected systems",
           {"kpis": [0, 0, 12, 3], "heard": [0, 3, 12, 9], "systems": [0, 12, 12, 12]}),
    ],
    "tablet": [
        _p("standard", "Hotspot", "Radio and display on the left, connected stations on the right",
           {"radio": [0, 0, 7, 13], "viz": [0, 13, 7, 11], "linked": [7, 0, 5, 24]}),
        _p("stations", "Stations", "Stations on the left, radio and display on the right",
           {"stations": [0, 0, 4, 24], "radio": [4, 0, 8, 13], "viz": [4, 13, 8, 11]}),
        _p("systems", "Systems", "Radio on top, systems and last heard below",
           {"radio": [0, 0, 12, 10], "systems": [0, 10, 7, 14], "heard": [7, 10, 5, 14]}),
        _p("classic", "Classic", "Key figures, last heard and connected systems",
           {"kpis": [0, 0, 12, 4], "heard": [0, 4, 12, 9], "systems": [0, 13, 12, 11]}),
    ],
    "portrait": [
        _p("standard", "Hotspot", "Radio on top, the stations below",
           {"radio": [0, 0, 12, 13], "stations": [0, 13, 12, 11]}),
        _p("linked", "Connected", "Radio and the connected stations",
           {"radio": [0, 0, 12, 12], "linked": [0, 12, 12, 12]}),
        _p("systems", "Systems", "Radio and the connected systems",
           {"radio": [0, 0, 12, 12], "systems": [0, 12, 12, 12]}),
        _p("classic", "Classic", "Key figures, last heard and connected systems",
           {"kpis": [0, 0, 12, 5], "heard": [0, 5, 12, 10], "systems": [0, 15, 12, 9]}),
    ],
    "landscape": [
        _p("standard", "Hotspot", "Radio on the left, connected stations on the right",
           {"radio": [0, 0, 7, 24], "linked": [7, 0, 5, 24]}),
        _p("cockpit", "Cockpit", "Radio and display side by side",
           {"radio": [0, 0, 6, 24], "viz": [6, 0, 6, 24]}),
        _p("stations", "Stations", "Stations on the left, radio on the right",
           {"stations": [0, 0, 5, 24], "radio": [5, 0, 7, 24]}),
    ],
}

RADIO_PARTS: List[Tuple[str, str]] = [
    ("leds", "LEDs in the bar of the radio"),
    ("heard", "Line „last heard“ in the display"),
    ("info", "Info line (connections, OpenBridge, version)"),
    ("today", "Statistics strip „today“"),
]


class LayoutError(ValueError):
    """A layout that cannot be saved (overlap, outside the grid, unknown block)."""


def block(bid: str) -> Optional[Dict[str, Any]]:
    return _BY_ID.get(bid)


def default_layout(cls: str) -> Dict[str, List[int]]:
    return copy.deepcopy(PRESETS[cls][0]["layout"])


def _overlap(a: List[int], b: List[int]) -> bool:
    return a[0] < b[0] + b[2] and b[0] < a[0] + a[2] and a[1] < b[1] + b[3] and b[1] < a[1] + a[3]


def clean_class(value: Any, strict: bool = False, label: str = "") -> Dict[str, List[int]]:
    """One arrangement {block: [x, y, w, h]}. strict: errors instead of quietly dropping bad blocks."""
    if not isinstance(value, dict):
        if strict:
            raise LayoutError(f"{label}: an object {{block: [x, y, w, h]}} is expected.")
        return {}
    out: Dict[str, List[int]] = {}
    for bid, rect in value.items():
        bid = str(bid)
        kind = _BY_ID.get(bid)
        if not kind:
            if strict:
                raise LayoutError(f"{label}: unknown block „{bid}“.")
            continue
        try:
            x, y, w, h = (int(v) for v in rect)
            if any(isinstance(v, bool) for v in rect):
                raise TypeError
        except (TypeError, ValueError):
            if strict:
                raise LayoutError(f"{label}: {kind['name']} needs four whole numbers [x, y, width, height].")
            continue
        r = [x, y, w, h]
        if x < 0 or y < 0 or w < 1 or h < 1 or x + w > COLS or y + h > ROWS:
            if strict:
                raise LayoutError(f"{label}: {kind['name']} lies outside the grid of {COLS}×{ROWS}.")
            continue
        clash = next((o for o, orect in out.items() if _overlap(r, orect)), None)
        if clash:
            if strict:
                raise LayoutError(f"{label}: {kind['name']} overlaps {_BY_ID[clash]['name']}.")
            continue
        out[bid] = r
    if strict and value and not out:
        raise LayoutError(f"{label}: at least one block.")
    return out


def clean_layout(value: Any, strict: bool = True) -> Dict[str, Dict[str, List[int]]]:
    """The stored value: only the classes the admin arranged himself. Empty class = default template."""
    if isinstance(value, str):
        try:
            value = json.loads(value or "{}")
        except ValueError as e:
            if strict:
                raise LayoutError(f"Live view: invalid JSON ({e}).")
            return {}
    if value is None:
        return {}
    if not isinstance(value, dict):
        if strict:
            raise LayoutError("Live view: an object {class: {block: [x, y, w, h]}} is expected.")
        return {}
    names = dict((c[0], c[1]) for c in CLASSES)
    out: Dict[str, Dict[str, List[int]]] = {}
    for cls, arrangement in value.items():
        if cls not in names:
            if strict:
                raise LayoutError(f"Live view: unknown device class „{cls}“.")
            continue
        blocks = clean_class(arrangement, strict, names[cls])
        if blocks:
            out[cls] = blocks
    return out


def effective(value: Any) -> Dict[str, Dict[str, List[int]]]:
    """What the browsers get: every class, arranged by the admin or the default template."""
    own = clean_layout(value, strict=False)
    return {cls: own.get(cls) or default_layout(cls) for cls in CLASS_IDS}


def public_config(live: Any) -> Dict[str, Any]:
    """The ``live`` part of /api/config: arrangement of every class, radio design and contents."""
    live = live if isinstance(live, dict) else {}
    radio = live.get("radio") if isinstance(live.get("radio"), dict) else {}
    skin = live.get("skin") if live.get("skin") in [s[0] for s in SKINS] else SKINS[0][0]
    viz = live.get("viz") if live.get("viz") in [v[0] for v in VIZ] else VIZ[0][0]
    return {
        "layout": effective(live.get("layout")),
        "custom": sorted(clean_layout(live.get("layout"), strict=False)),
        "skin": skin,
        "viz": viz,
        "visitor_choice": live.get("visitor_choice", True) is not False,
        "radio": {k: radio.get(k, True) is not False for k, _ in RADIO_PARTS},
    }


def meta() -> Dict[str, Any]:
    """Building blocks, templates and choices for the dashboard and the admin editor."""
    return {"cols": COLS, "rows": ROWS, "classes": [list(c) for c in CLASSES], "blocks": copy.deepcopy(BLOCKS),
            "presets": copy.deepcopy(PRESETS), "skins": [list(s) for s in SKINS], "viz": [list(v) for v in VIZ],
            "radio_parts": [list(p) for p in RADIO_PARTS]}
