import json
import os
import re
import threading
import time

from flask import Flask, jsonify, render_template, request, url_for
from flask_sock import Sock
from simple_websocket import ConnectionClosed

app = Flask(__name__)
# The server pings every board and drops the ones that stop answering,
# so the "boards online" counter on the page is the number of LIVE sockets.
app.config["SOCK_SERVER_OPTIONS"] = {"ping_interval": 5}
sock = Sock(app)

START_TIME = time.time()
lock = threading.Lock()       # guards STATE and clients
send_lock = threading.Lock()  # only one websocket write at a time
clients = {}                  # ws -> {"ip": str, "since": float}

# (id, css key, label) - ids must match the `switch` in the firmware
MODES = [
    {"id": 0, "key": "off", "label": "Выкл"},
    {"id": 1, "key": "white", "label": "Белый"},
    {"id": 2, "key": "newyear", "label": "Новый год"},
    {"id": 3, "key": "rainbow", "label": "Радуга"},
    {"id": 4, "key": "strobe", "label": "Строб"},
    {"id": 5, "key": "custom", "label": "Свой цвет"},
    {"id": 6, "key": "ripple", "label": "Ripple"},
]
RIPPLE_PARAMS = [
    {"key": "hue_gap", "label": "Hue gap"},
    {"key": "hue_range", "label": "Hue range"},
    {"key": "ripple_step", "label": "Ripple step"},
]

STATE = {  # exactly what the boards receive over the websocket
    "led_mode": 0,
    "speed": 30,
    "brightness": 100,
    "custom_color": 0xFFFFFF,
    "ripple": {
        "hue_gap": 10,
        "hue_range": 5,
        "ripple_step": 15,
    },
}

HEX_RE = re.compile(r"#[0-9a-fA-F]{6}")


# ---------- helpers ----------

def body():
    """JSON body as a dict (empty dict if the body is missing or not an object)."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def as_int(value, lo, hi):
    """int in [lo, hi] or None. Accepts 12 and "12", rejects bools, junk and out of range."""
    if isinstance(value, bool):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if lo <= number <= hi else None


def bad(message):
    return jsonify(status="error", error=message), 400


def hex_of(number):
    return "#{:06X}".format(number)


def ui_state():
    """State for the browser: same as STATE, but the colour is '#RRGGBB'."""
    with lock:
        return {
            "led_mode": STATE["led_mode"],
            "speed": STATE["speed"],
            "brightness": STATE["brightness"],
            "custom_color": hex_of(STATE["custom_color"]),
            "ripple": dict(STATE["ripple"]),
        }


def push(mutate):
    """Change STATE under the lock, then send the new state to every board."""
    with lock:
        mutate()
        message = json.dumps(STATE)
    broadcast(message)


def broadcast(message):
    with lock:
        targets = list(clients)  # copy: other threads add/remove clients
    dead = []
    with send_lock:
        for ws in targets:
            try:
                ws.send(message)
            except Exception:
                dead.append(ws)
    if dead:
        with lock:
            for ws in dead:
                clients.pop(ws, None)


@app.context_processor
def static_with_version():
    """static_v('app.js') -> /static/app.js?v=<mtime>, so browsers never keep a stale copy."""
    def static_v(filename):
        try:
            version = int(os.path.getmtime(os.path.join(app.static_folder, filename)))
        except OSError:
            version = 0
        return url_for("static", filename=filename, v=version)
    return {"static_v": static_v}


# ---------- pages and API ----------

@app.get("/")
def index():
    state = ui_state()
    return render_template(
        "index.html",
        s=state,
        boot=state,
        modes=MODES,
        ripple_params=RIPPLE_PARAMS,
    )


@app.get("/api/status")
def status():
    now = time.time()
    with lock:
        boards = [
            {"ip": info["ip"], "connected_for": int(now - info["since"])}
            for info in clients.values()
        ]
    return jsonify(
        count=len(boards),
        boards=boards,
        uptime=int(now - START_TIME),
        state=ui_state(),
    )


@app.post("/set_mode/<int:new_mode>")
def set_mode(new_mode):
    if not 0 <= new_mode < len(MODES):
        return bad("unknown mode")
    push(lambda: STATE.update(led_mode=new_mode))
    return jsonify(status="ok", led_mode=new_mode)


@app.post("/set_speed")
def set_speed():
    speed = as_int(body().get("speed"), 0, 1000)
    if speed is None:
        return bad("speed must be 0..1000")
    push(lambda: STATE.update(speed=speed))
    return jsonify(status="ok", speed=speed)


@app.post("/set_brightness")
def set_brightness():
    brightness = as_int(body().get("brightness"), 0, 255)
    if brightness is None:
        return bad("brightness must be 0..255")
    push(lambda: STATE.update(brightness=brightness))
    return jsonify(status="ok", brightness=brightness)


@app.post("/set_color")
def set_color():
    color = body().get("color")
    if not isinstance(color, str) or not HEX_RE.fullmatch(color):
        return bad("color must look like #RRGGBB")
    value = int(color[1:], 16)
    push(lambda: STATE.update(custom_color=value))
    return jsonify(status="ok", custom_color=value, color=hex_of(value))


@app.post("/update_slider")
def update_slider():
    data = body()
    name = data.get("slider_name")
    value = as_int(data.get("slider_value"), 0, 100)
    if name not in STATE["ripple"]:
        return bad("unknown slider")
    if value is None:
        return bad("slider_value must be 0..100")
    push(lambda: STATE["ripple"].update({name: value}))
    return jsonify(status="ok", slider_name=name, slider_value=value)


@sock.route("/ws")  # websocket url for the boards
def websocket(ws):
    info = {"ip": request.remote_addr, "since": time.time()}
    with lock:
        clients[ws] = info
        first_message = json.dumps(STATE)
    try:
        with send_lock:
            ws.send(first_message)
        while True:
            message = ws.receive()  # the library answers pings/pongs while we wait
            if message:
                print("From ESP:", message)
    except ConnectionClosed:
        pass
    except Exception as error:
        print("websocket error:", error)
    finally:
        with lock:
            clients.pop(ws, None)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=8082, threaded=True)
