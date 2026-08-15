// ============================================================================
// Sandboxels Multiplayer Mod
// Host or join a "server" (really a direct P2P WebRTC link via PeerJS' free
// public broker — no server to set up) and see the same pixel world live.
//
// HOW IT WORKS
// - The host runs the simulation like normal. Every tick it diffs the pixel
//   grid against what it last sent and streams only the changes to clients.
// - Clients pause their own local simulation (so it can't drift out of sync)
//   but keep drawing/erasing normally — those draws are forwarded to the
//   host, which applies them and streams the result back to everyone.
// - If the host has mods enabled that a joining client doesn't, those mods'
//   script files are temporarily injected into the client for the session
//   (not saved to their mod list / localStorage).
//
// Install: paste this file's raw URL into the in-game Mod Manager, or paste
// the code directly, then refresh.
//
// Known limitations (read before reporting a "bug"):
// - Relies on Sandboxels internals (pixelMap, currentPixels, createPixel,
//   deletePixel, enabledMods, paused, width/height) as of the version this
//   was written against. If a future Sandboxels update renames these, the
//   mod will need small updates to match.
// - Mod sync re-executes the mod's script tag live, without a page refresh.
//   Mods that only add elements/reactions/behaviors pick this up fine. Mods
//   that need a fresh page load to hook into init-time-only events may not
//   fully work until the client manually enables + refreshes.
// - Grid size mismatches between host and client aren't auto-resized;
//   pixels outside the client's own bounds are just skipped.
// ============================================================================

(function () {
	"use strict";

	if (window.SandboxelsMP) { return; } // already loaded

	const PEERJS_URL = "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js";
	const ROOM_PREFIX = "sbxmp-";
	const SYNC_EVERY_TICKS = 1; // lower = smoother, more bandwidth

	const MP = {
		role: null,        // null | "host" | "client"
		peer: null,
		conns: [],          // host: array of DataConnections
		conn: null,          // client: single DataConnection to host
		applyingRemote: false,
		lastSnapshot: new Map(),
		tickCounter: 0,
		wasPaused: false,
		injectedMods: new Set(),
		roomCode: null
	};
	window.SandboxelsMP = MP;

	// ---------------------------------------------------------------------
	// Small helpers into the game's real internals (confirmed against the
	// actual Sandboxels source, not guessed).
	// ---------------------------------------------------------------------

	function keyOf(x, y) { return x + "," + y; }

	function pixelToData(p) {
		const data = { e: p.element };
		if (p.color) data.c = p.color;
		if (typeof p.temp === "number") data.t = Math.round(p.temp);
		// Best-effort carry-over of a few common bits of extra pixel state.
		// (Not exhaustive — exotic mod-added properties may not sync.)
		const extra = ["charge", "burning", "life", "health", "hp"];
		for (const k of extra) { if (p[k] !== undefined) data[k] = p[k]; }
		return data;
	}

	function buildFullSnapshot() {
		const list = [];
		for (const p of currentPixels) {
			if (!p) continue;
			list.push([p.x, p.y, pixelToData(p)]);
		}
		return list;
	}

	function inBounds(x, y) {
		return x >= 0 && x <= width && y >= 0 && y <= height;
	}

	function applyPixelData(x, y, data) {
		if (!inBounds(x, y)) return;
		MP.applyingRemote = true;
		try {
			if (!isEmpty(x, y, true)) deletePixel(x, y);
			if (data && data.e && data.e !== "empty" && elements[data.e]) {
				createPixel(data.e, x, y);
				const p = pixelMap[x] && pixelMap[x][y];
				if (p) {
					if (data.c) p.color = data.c;
					if (data.t !== undefined) p.temp = data.t;
					const extra = ["charge", "burning", "life", "health", "hp"];
					for (const k of extra) { if (data[k] !== undefined) p[k] = data[k]; }
				}
			}
		} catch (e) { console.warn("[MP] applyPixelData error", e); }
		MP.applyingRemote = false;
	}

	function applyRemoveAt(key) {
		const [xs, ys] = key.split(",");
		const x = Number(xs), y = Number(ys);
		if (!inBounds(x, y)) return;
		MP.applyingRemote = true;
		try { if (!isEmpty(x, y, true)) deletePixel(x, y); } catch (e) { /* ignore */ }
		MP.applyingRemote = false;
	}

	function computeDiff() {
		const newMap = new Map();
		for (const p of currentPixels) {
			if (!p) continue;
			newMap.set(keyOf(p.x, p.y), pixelToData(p));
		}
		const add = [];
		for (const [k, v] of newMap) {
			const old = MP.lastSnapshot.get(k);
			if (!old || old.e !== v.e || old.c !== v.c || old.t !== v.t) add.push([k, v]);
		}
		const remove = [];
		for (const k of MP.lastSnapshot.keys()) {
			if (!newMap.has(k)) remove.push(k);
		}
		MP.lastSnapshot = newMap;
		if (add.length || remove.length) return { add, remove };
		return null;
	}

	// ---------------------------------------------------------------------
	// Wrap the real createPixel/deletePixel so a client's own drawing gets
	// forwarded to the host. Guarded by MP.applyingRemote so pixels coming
	// FROM the network don't get bounced back out.
	// ---------------------------------------------------------------------

	const _createPixel = createPixel;
	const _deletePixel = deletePixel;

	window.createPixel = function (element, x, y) {
		const result = _createPixel(element, x, y);
		if (MP.role === "client" && !MP.applyingRemote && MP.conn && MP.conn.open) {
			MP.conn.send({ type: "action", op: "create", element, x, y });
		}
		return result;
	};

	window.deletePixel = function (x, y) {
		const result = _deletePixel(x, y);
		if (MP.role === "client" && !MP.applyingRemote && MP.conn && MP.conn.open) {
			MP.conn.send({ type: "action", op: "delete", x, y });
		}
		return result;
	};

	// ---------------------------------------------------------------------
	// Host-side tick hook: diff + broadcast.
	// ---------------------------------------------------------------------

	runEveryTick(function () {
		if (MP.role !== "host" || MP.conns.length === 0) return;
		MP.tickCounter++;
		if (MP.tickCounter % SYNC_EVERY_TICKS !== 0) return;
		const diff = computeDiff();
		if (!diff) return;
		const msg = { type: "diff", add: diff.add, remove: diff.remove };
		for (const c of MP.conns) { if (c.open) c.send(msg); }
	});

	// ---------------------------------------------------------------------
	// Mod syncing: temporarily inject any mod script the host has enabled
	// that the client doesn't. Never touches localStorage — session only.
	// ---------------------------------------------------------------------

	function syncModsFromHost(hostMods) {
		if (!Array.isArray(hostMods)) return;
		const localMods = new Set((window.enabledMods || []).map(String));
		let added = 0;
		for (const src of hostMods) {
			if (localMods.has(src) || MP.injectedMods.has(src)) continue;
			MP.injectedMods.add(src);
			const script = document.createElement("script");
			script.src = src;
			script.setAttribute("data-mp-temp-mod", "true");
			script.addEventListener("load", () => log("Loaded host mod: " + src));
			script.addEventListener("error", () => log("Failed to load host mod: " + src));
			document.head.appendChild(script);
			added++;
		}
		if (added > 0) log("Syncing " + added + " mod(s) from host for this session.");
	}

	// ---------------------------------------------------------------------
	// Connection setup
	// ---------------------------------------------------------------------

	function handleHostConnection(conn) {
		conn.on("open", () => {
			MP.conns.push(conn);
			log("Client connected: " + conn.peer);
			updateStatus();
			conn.send({
				type: "init",
				width, height,
				pixels: buildFullSnapshot(),
				mods: window.enabledMods || []
			});
			MP.lastSnapshot = new Map(buildFullSnapshot().map(([x, y, d]) => [keyOf(x, y), d]));
		});
		conn.on("data", (msg) => {
			if (!msg || msg.type !== "action") return;
			if (msg.op === "create") {
				try { createPixel(msg.element, msg.x, msg.y); } catch (e) { /* ignore */ }
			} else if (msg.op === "delete") {
				try { if (!isEmpty(msg.x, msg.y, true)) deletePixel(msg.x, msg.y); } catch (e) { /* ignore */ }
			}
		});
		conn.on("close", () => {
			MP.conns = MP.conns.filter((c) => c !== conn);
			log("Client disconnected: " + conn.peer);
			updateStatus();
		});
	}

	function startHost(customCode) {
		loadPeerJS(() => {
			MP.role = "host";
			MP.roomCode = customCode || (ROOM_PREFIX + Math.random().toString(36).slice(2, 8));
			MP.peer = new Peer(MP.roomCode);
			MP.peer.on("open", (id) => {
				MP.roomCode = id;
				log("Hosting as: " + id);
				updateStatus();
			});
			MP.peer.on("connection", handleHostConnection);
			MP.peer.on("error", (err) => {
				log("Peer error: " + err.type);
				if (err.type === "unavailable-id") {
					log("That room code is taken, try another.");
					stopMultiplayer();
				}
			});
		});
	}

	function startClient(hostCode) {
		loadPeerJS(() => {
			MP.role = "client";
			MP.wasPaused = !!window.paused;
			window.paused = true; // freeze local sim; drawing still works
			MP.peer = new Peer();
			MP.peer.on("open", () => {
				const conn = MP.peer.connect(hostCode, { reliable: true });
				MP.conn = conn;
				conn.on("open", () => {
					log("Connected to host: " + hostCode);
					updateStatus();
				});
				conn.on("data", (msg) => {
					if (!msg) return;
					if (msg.type === "init") {
						log("Receiving world from host (" + msg.pixels.length + " pixels)...");
						clearAll();
						for (const [x, y, data] of msg.pixels) applyPixelData(x, y, data);
						syncModsFromHost(msg.mods);
					} else if (msg.type === "diff") {
						for (const [key, data] of msg.add) {
							const [xs, ys] = key.split(",");
							applyPixelData(Number(xs), Number(ys), data);
						}
						for (const key of msg.remove) applyRemoveAt(key);
					}
				});
				conn.on("close", () => {
					log("Disconnected from host.");
					stopMultiplayer();
				});
			});
			MP.peer.on("error", (err) => {
				log("Peer error: " + err.type);
				if (err.type === "peer-unavailable") log("No host found with that room code.");
				stopMultiplayer();
			});
		});
	}

	function stopMultiplayer() {
		if (MP.role === "client") window.paused = MP.wasPaused;
		if (MP.peer) { try { MP.peer.destroy(); } catch (e) { /* ignore */ } }
		MP.role = null;
		MP.peer = null;
		MP.conn = null;
		MP.conns = [];
		MP.lastSnapshot = new Map();
		updateStatus();
		log("Left multiplayer.");
	}

	// ---------------------------------------------------------------------
	// PeerJS loader
	// ---------------------------------------------------------------------

	function loadPeerJS(cb) {
		if (window.Peer) { cb(); return; }
		log("Loading networking library...");
		const s = document.createElement("script");
		s.src = PEERJS_URL;
		s.onload = cb;
		s.onerror = () => log("Couldn't load PeerJS — check your network/ad-blocker.");
		document.head.appendChild(s);
	}

	// ---------------------------------------------------------------------
	// UI
	// ---------------------------------------------------------------------

	let panelEl, statusEl, logEl, roomInputEl, joinInputEl;

	function log(msg) {
		console.log("[MP]", msg);
		if (!logEl) return;
		const line = document.createElement("div");
		line.textContent = msg;
		logEl.appendChild(line);
		logEl.scrollTop = logEl.scrollHeight;
		while (logEl.childNodes.length > 40) logEl.removeChild(logEl.firstChild);
	}

	function updateStatus() {
		if (!statusEl) return;
		if (MP.role === "host") {
			statusEl.textContent = "Hosting — room code: " + MP.roomCode + " (" + MP.conns.length + " connected)";
		} else if (MP.role === "client") {
			statusEl.textContent = MP.conn && MP.conn.open ? "Connected as client" : "Connecting...";
		} else {
			statusEl.textContent = "Not connected";
		}
	}

	function buildUI() {
		const toggle = document.createElement("button");
		toggle.textContent = "🌐 Multiplayer";
		Object.assign(toggle.style, {
			position: "fixed", top: "8px", right: "8px", zIndex: 99999,
			padding: "6px 10px", cursor: "pointer", borderRadius: "6px",
			border: "1px solid #555", background: "#222", color: "#fff", fontSize: "13px"
		});
		document.body.appendChild(toggle);

		panelEl = document.createElement("div");
		Object.assign(panelEl.style, {
			position: "fixed", top: "40px", right: "8px", zIndex: 99999,
			width: "260px", padding: "10px", borderRadius: "8px",
			background: "rgba(20,20,20,0.95)", color: "#eee",
			fontFamily: "sans-serif", fontSize: "12px", border: "1px solid #555",
			display: "none", boxShadow: "0 4px 16px rgba(0,0,0,0.5)"
		});
		panelEl.innerHTML = `
			<div style="font-weight:bold;margin-bottom:6px;">Multiplayer</div>
			<div id="mpStatus" style="margin-bottom:8px;opacity:0.85;">Not connected</div>
			<div style="margin-bottom:6px;">
				<input id="mpRoomInput" placeholder="Room code (optional)" style="width:100%;box-sizing:border-box;margin-bottom:4px;padding:4px;">
				<button id="mpHostBtn" style="width:100%;padding:5px;cursor:pointer;">Host Server</button>
			</div>
			<div style="margin-bottom:6px;">
				<input id="mpJoinInput" placeholder="Enter room code" style="width:100%;box-sizing:border-box;margin-bottom:4px;padding:4px;">
				<button id="mpJoinBtn" style="width:100%;padding:5px;cursor:pointer;">Join Server</button>
			</div>
			<button id="mpLeaveBtn" style="width:100%;padding:5px;cursor:pointer;margin-bottom:6px;">Leave</button>
			<div id="mpLog" style="max-height:120px;overflow-y:auto;border-top:1px solid #444;padding-top:4px;opacity:0.75;"></div>
		`;
		document.body.appendChild(panelEl);

		statusEl = panelEl.querySelector("#mpStatus");
		logEl = panelEl.querySelector("#mpLog");
		roomInputEl = panelEl.querySelector("#mpRoomInput");
		joinInputEl = panelEl.querySelector("#mpJoinInput");

		toggle.onclick = () => {
			panelEl.style.display = panelEl.style.display === "none" ? "block" : "none";
		};
		panelEl.querySelector("#mpHostBtn").onclick = () => {
			if (MP.role) stopMultiplayer();
			startHost(roomInputEl.value.trim() || undefined);
		};
		panelEl.querySelector("#mpJoinBtn").onclick = () => {
			const code = joinInputEl.value.trim();
			if (!code) { log("Enter a room code first."); return; }
			if (MP.role) stopMultiplayer();
			startClient(code);
		};
		panelEl.querySelector("#mpLeaveBtn").onclick = () => stopMultiplayer();
	}

	buildUI();
	log("Multiplayer mod loaded. Click \"🌐 Multiplayer\" to host or join.");
})();
