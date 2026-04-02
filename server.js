const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const MAX_PLAYERS = 4;
const SUITS = [
  "gold", "sword", "map", "key", "chest",
  "cannon", "anchor", "hook", "oracle", "kraken", "mermaid"
];
const SUIT_LABEL = {
  gold: "Gold", sword: "Sword", map: "Map", key: "Key", chest: "Chest",
  cannon: "Cannon", anchor: "Anchor", hook: "Hook", oracle: "Oracle", kraken: "Kraken", mermaid: "Mermaid"
};
const THEME = {
  gold: "linear-gradient(180deg,#fcd34d,#92400e)",
  sword: "linear-gradient(180deg,#cbd5e1,#334155)",
  map: "linear-gradient(180deg,#f5deb3,#8b5a2b)",
  key: "linear-gradient(180deg,#fde68a,#a16207)",
  chest: "linear-gradient(180deg,#b45309,#451a03)",
  cannon: "linear-gradient(180deg,#64748b,#0f172a)",
  anchor: "linear-gradient(180deg,#38bdf8,#1e3a8a)",
  hook: "linear-gradient(180deg,#f59e0b,#78350f)",
  oracle: "linear-gradient(180deg,#a78bfa,#4c1d95)",
  kraken: "linear-gradient(180deg,#ec4899,#831843)",
  mermaid: "linear-gradient(180deg,#22d3ee,#0f766e)"
};

const rooms = {};

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    const start = suit === "mermaid" ? 4 : 2;
    const end = suit === "mermaid" ? 9 : 7;
    for (let value = start; value <= end; value++) deck.push({ suit, value, id: uuidv4() });
  }
  return shuffle(deck);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function drawInitialDiscard(deck) {
  const discard = [];
  for (const suit of SUITS) {
    const idx = deck.findIndex(c => c.suit === suit && c.value === (suit === "mermaid" ? 4 : 2));
    discard.push(deck.splice(idx, 1)[0]);
  }
  return discard;
}

function createRoom(hostName) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  const deck = makeDeck();
  const discard = drawInitialDiscard(deck);
  rooms[roomId] = {
    id: roomId,
    state: "lobby",
    players: [],
    hostSocketId: null,
    turn: 0,
    deck,
    discard,
    playArea: [],
    pending: null,
    log: [],
    chat: [],
    winner: null,
    winnerTable: []
  };
  return roomId;
}

function avatarFor(name) {
  return `https://api.dicebear.com/9.x/adventurer/svg?seed=${encodeURIComponent(name || "Pirate")}`;
}

function scorePlayer(player) {
  const best = {};
  for (const suit of Object.keys(player.bank)) {
    const top = player.bank[suit][player.bank[suit].length - 1];
    if (top) best[suit] = top.value;
  }
  return Object.values(best).reduce((a, b) => a + b, 0);
}

function roomView(room, socketId) {
  return {
    id: room.id,
    state: room.state,
    inviteLink: `/ ?room=${room.id}`.replace(" ", ""),
    hostSocketId: room.hostSocketId,
    turn: room.turn,
    deckCount: room.deck.length,
    discardCount: room.discard.length,
    playArea: room.playArea,
    pending: room.pending,
    log: room.log.slice(-8),
    chat: room.chat.slice(-40),
    winner: room.winner,
    winnerTable: room.winnerTable,
    you: socketId,
    players: room.players.map((p, idx) => ({
      id: p.id,
      index: idx,
      name: p.name,
      avatar: p.avatar,
      connected: p.connected,
      score: scorePlayer(p),
      bankTop: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards[cards.length - 1] || null])),
      bank: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.map(card => ({ ...card }))])),
      bankCounts: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.length])),
      bankTotalCards: Object.values(p.bank).reduce((n, cards) => n + cards.length, 0)
    }))
  };
}

function emitRoom(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  for (const p of room.players) io.to(p.id).emit("state", roomView(room, p.id));
}

function addLog(room, msg) {
  room.log.push(msg);
  room.log = room.log.slice(-50);
}

function ensurePlayer(room, socketId) {
  return room.players.find(p => p.id === socketId);
}

function topBankCard(player, suit) {
  const pile = player.bank[suit];
  return pile && pile.length ? pile[pile.length - 1] : null;
}

function hasBankSuit(player, suit) {
  return !!topBankCard(player, suit);
}

function addToBank(player, card) {
  if (!player.bank[card.suit]) player.bank[card.suit] = [];
  player.bank[card.suit].push(card);
}

function removeTopBankCard(player, suit) {
  if (!player.bank[suit] || !player.bank[suit].length) return null;
  return player.bank[suit].pop();
}

function collectPlayArea(room, player) {
  for (const card of room.playArea) addToBank(player, card);
  room.playArea = [];
  room.pending = null;
}

function discardPlayArea(room) {
  room.discard.push(...room.playArea);
  room.playArea = [];
  room.pending = null;
}

function nextTurn(room) {
  room.pending = null;
  room.playArea = [];
  room.turn = (room.turn + 1) % room.players.length;
}

function currentPlayer(room) {
  return room.players[room.turn];
}

function duplicateSuitInPlay(playArea) {
  const seen = new Set();
  for (const c of playArea) {
    if (seen.has(c.suit)) return true;
    seen.add(c.suit);
  }
  return false;
}

function protectedCardsOnBust(playArea) {
  const anchorIndex = playArea.findIndex(c => c.suit === "anchor");
  if (anchorIndex === -1) return [];
  return playArea.slice(0, anchorIndex);
}

function randomTake(discard, count) {
  const taken = [];
  for (let i = 0; i < count && discard.length; i++) {
    const idx = Math.floor(Math.random() * discard.length);
    taken.push(discard.splice(idx, 1)[0]);
  }
  return taken;
}

function endGameIfNeeded(room) {
  if (room.deck.length > 0) return false;
  room.state = "ended";
  room.winnerTable = room.players
    .map(p => ({ name: p.name, score: scorePlayer(p), avatar: p.avatar }))
    .sort((a, b) => b.score - a.score);
  room.winner = room.winnerTable[0] || null;
  addLog(room, `🏆 ${room.winner?.name || "Niemand"} gewinnt!`);
  return true;
}

function canBank(room) {
  if (room.playArea.length === 0) return false;
  if (room.pending?.type === "kraken") return false;
  if (room.pending && room.pending.required) return false;
  return true;
}

function applyCardEffect(room, player, card) {
  const opponents = room.players.filter(p => p.id !== player.id);

  if (card.suit === "oracle") {
    room.pending = { type: "oraclePeek", peek: room.deck[room.deck.length - 1] || null };
    addLog(room, `🔮 ${player.name} sieht die nächste Karte.`);
    return;
  }

  if (card.suit === "kraken") {
    room.pending = { type: "kraken", remaining: 2, required: true };
    addLog(room, `🐙 ${player.name} muss noch 2 Karten hinzufügen.`);
    return;
  }

  if (card.suit === "map") {
    const options = [];
    const used = new Set();
    while (options.length < 3 && used.size < room.discard.length) {
      const idx = Math.floor(Math.random() * room.discard.length);
      if (used.has(idx)) continue;
      used.add(idx);
      options.push(room.discard[idx]);
    }
    room.pending = { type: "mapChoice", options, required: options.length > 0 };
    addLog(room, `🗺️ ${player.name} darf 1 von ${options.length} Ablagestapel-Karten wählen.`);
    return;
  }

  if (card.suit === "hook") {
    const options = Object.values(player.bank).flat().map(c => ({ ...c }));
    room.pending = { type: "hookChoice", options, required: options.length > 0 };
    addLog(room, `🪝 ${player.name} darf 1 eigene Bank-Karte erneut ausspielen.`);
    return;
  }

  if (card.suit === "cannon") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "cannonChoice", options, required: options.length > 0 };
    addLog(room, `💣 ${player.name} darf 1 Karte aus einer gegnerischen Bank abwerfen.`);
    return;
  }

  if (card.suit === "sword") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top && !hasBankSuit(player, suit)) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "swordChoice", options, required: options.length > 0 };
    addLog(room, `⚔️ ${player.name} darf 1 fremde Kartenart stehlen, die er noch nicht hat.`);
    return;
  }

  if (card.suit === "key" || card.suit === "chest") {
    addLog(room, `🗝️/🧰 ${player.name} hat ${SUIT_LABEL[card.suit]} gezogen.`);
  }

  if (card.suit === "gold") addLog(room, `💰 ${player.name} hat Gold gezogen.`);
  if (card.suit === "anchor") addLog(room, `⚓ Vor dem Anker gezogene Karten sind gesichert.`);
  if (card.suit === "mermaid") addLog(room, `🧜 Mermaid ist viel wert, hat aber keinen Soforteffekt.`);
}

function resolveBust(room, player) {
  const safe = protectedCardsOnBust(room.playArea);
  const sunk = room.playArea.filter(c => !safe.includes(c));
  for (const c of safe) addToBank(player, c);
  room.discard.push(...sunk);
  addLog(room, `💥 ${player.name} bustet und verliert ${sunk.length} Karte(n). ${safe.length} durch Anker gesichert.`);
  room.playArea = [];
  room.pending = null;
  nextTurn(room);
}

function afterCardResolved(room, player) {
  if (duplicateSuitInPlay(room.playArea)) {
    resolveBust(room, player);
    return;
  }
  if (room.pending?.type === "kraken") {
    room.pending.remaining -= 1;
    if (room.pending.remaining <= 0) room.pending = null;
    else room.pending.required = true;
  }
}

function bankCurrentTurn(room, player) {
  const collectedCount = room.playArea.length;
  const hasKey = room.playArea.some(c => c.suit === "key");
  const hasChest = room.playArea.some(c => c.suit === "chest");
  collectPlayArea(room, player);

  if (hasKey && hasChest) {
    const bonus = randomTake(room.discard, collectedCount);
    for (const c of bonus) addToBank(player, c);
    addLog(room, `🪙 ${player.name} aktiviert Key + Chest und bekommt ${bonus.length} Bonuskarte(n) aus dem Ablagestapel.`);
  }

  addLog(room, `✅ ${player.name} bankt ${collectedCount} Karte(n).`);
  endGameIfNeeded(room);
  if (room.state !== "ended") nextTurn(room);
}

app.get("/", (_, res) => {
  res.type("html").send(`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dead Man's Draw Online</title>
<style>
:root{--bg:#07111f;--panel:#101b2d;--panel2:#16233a;--line:#2a3b58;--text:#e9eef7;--muted:#9fb0c9;--accent:#60a5fa;--gold:#fbbf24;--danger:#fb7185;--ok:#34d399}
*{box-sizing:border-box} body{margin:0;background:radial-gradient(circle at top,#13233d,#07111f 60%);color:var(--text);font:14px/1.4 Inter,Segoe UI,Arial,sans-serif}
button,input{font:inherit} .wrap{max-width:1400px;margin:0 auto;padding:20px} .hero{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.title{font-size:34px;font-weight:800;letter-spacing:.4px} .title span{color:var(--gold)} .sub{color:var(--muted)}
.panel{background:linear-gradient(180deg,rgba(255,255,255,.03),rgba(255,255,255,.01));border:1px solid var(--line);border-radius:20px;box-shadow:0 12px 40px rgba(0,0,0,.25)}
.topbar{display:grid;grid-template-columns:320px 1fr 300px;gap:16px;align-items:start} @media (max-width:1100px){.topbar{grid-template-columns:1fr}}
.pad{padding:16px} .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center} input{width:100%;background:#0a1425;border:1px solid var(--line);color:var(--text);padding:12px 14px;border-radius:14px;outline:none}
.btn{border:none;border-radius:14px;padding:12px 16px;cursor:pointer;background:linear-gradient(180deg,#60a5fa,#2563eb);color:white;font-weight:700;box-shadow:0 8px 24px rgba(37,99,235,.35)}
.btn.secondary{background:linear-gradient(180deg,#334155,#1e293b);box-shadow:none}.btn.gold{background:linear-gradient(180deg,#fbbf24,#b45309)} .btn:disabled{opacity:.45;cursor:not-allowed}
.grid{display:grid;grid-template-columns:290px 1fr 320px;gap:16px;margin-top:16px} @media (max-width:1200px){.grid{grid-template-columns:1fr}}
.players{display:grid;gap:12px}.player{padding:14px;border-radius:18px;background:linear-gradient(180deg,#121f34,#0d1728);border:1px solid var(--line);position:relative;overflow:hidden}
.player.active{outline:2px solid rgba(96,165,250,.5);box-shadow:0 0 0 4px rgba(96,165,250,.09)} .playerHead{display:flex;align-items:center;gap:12px}
.avatar{width:44px;height:44px;border-radius:50%;background:#0b1322;border:1px solid var(--line)} .name{font-weight:800}.score{color:var(--gold);font-weight:800}.badge{padding:4px 8px;border-radius:999px;background:#0a1425;border:1px solid var(--line);color:var(--muted);font-size:12px}
.bank{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}.mini{width:40px;height:56px;border-radius:10px;border:1px solid rgba(255,255,255,.18);display:flex;align-items:flex-end;justify-content:center;padding:4px;font-size:11px;font-weight:800;position:relative;overflow:hidden}
.center{padding:16px}.boardTop{display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap}.stats{display:flex;gap:10px;flex-wrap:wrap}.stat{padding:10px 12px;border-radius:14px;background:#0a1425;border:1px solid var(--line);color:var(--muted)} .stat b{color:var(--text)}
.playZone{margin-top:16px;padding:18px;border-radius:18px;background:linear-gradient(180deg,#0d1728,#0a1425);border:1px dashed #395174;min-height:240px;position:relative;overflow:hidden}
.playArea{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start}.card{width:126px;height:176px;border-radius:18px;border:1px solid rgba(255,255,255,.14);position:relative;padding:12px;display:flex;flex-direction:column;justify-content:space-between;color:white;box-shadow:0 16px 40px rgba(0,0,0,.28);transform-origin:center bottom;animation:deal .28s ease both;overflow:hidden}.card::before{content:'';position:absolute;inset:-1px;background:linear-gradient(135deg,rgba(255,255,255,.28),rgba(255,255,255,0),rgba(56,189,248,.22));pointer-events:none}.card::after{content:'';position:absolute;inset:0;background:radial-gradient(circle at top,rgba(255,255,255,.14),transparent 45%);pointer-events:none}
@keyframes deal{from{transform:translateY(18px) scale(.92);opacity:0}to{transform:none;opacity:1}} @keyframes bankFlash{0%{transform:translateY(0) scale(1);filter:brightness(1)}35%{transform:translateY(-18px) scale(1.08);filter:brightness(1.45)}100%{transform:translateY(-70px) scale(.72);opacity:.08;filter:brightness(.8)}} @keyframes sinkFlash{0%{transform:translateY(0) scale(1);opacity:1}35%{transform:translateY(8px) rotate(-5deg) scale(1.03);filter:brightness(1.1)}100%{transform:translateY(120px) rotate(-16deg) scale(.78);opacity:0;filter:blur(2px) brightness(.7)}} @keyframes glowPulse{from{box-shadow:0 0 0 rgba(56,189,248,0),0 16px 40px rgba(0,0,0,.28)}to{box-shadow:0 0 22px rgba(56,189,248,.28),0 16px 40px rgba(0,0,0,.38)}} .card:hover{transform:translateY(-8px) scale(1.03);animation:glowPulse .7s ease-in-out infinite alternate}.card.banking{animation:bankFlash .7s ease forwards}.card.sinking{animation:sinkFlash .8s ease forwards} .cardTop{display:flex;justify-content:space-between;font-weight:900}.cardSuit{font-size:14px;opacity:.95}.cardValue{font-size:28px}.cardArt{flex:1;display:flex;align-items:center;justify-content:center;font-size:44px;text-shadow:0 2px 14px rgba(0,0,0,.25)} .cardBottom{font-weight:800;font-size:13px;opacity:.92}
.controls{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}.choices{margin-top:16px}.choiceTitle{font-weight:800;margin-bottom:10px}.choiceGrid{display:flex;gap:10px;flex-wrap:wrap}
.side .sectionTitle{font-size:16px;font-weight:800;margin-bottom:10px}.chatBox,.logBox{height:220px;overflow:auto;padding:12px;border-radius:16px;background:#0a1425;border:1px solid var(--line)} .chatMsg,.logMsg{margin:0 0 8px;color:var(--muted)} .chatMsg b,.logMsg b{color:var(--text)}
.notice{margin-top:12px;padding:12px 14px;border-radius:14px;background:#0a1425;border:1px solid var(--line);color:var(--muted)} .peek{color:#c4b5fd}.danger{color:var(--danger)} .ok{color:var(--ok)} .winScreen{position:fixed;inset:0;background:rgba(2,6,23,.84);display:none;place-items:center;padding:20px;backdrop-filter:blur(8px)} .winScreen.show{display:grid}
.winCard{width:min(520px,100%);padding:28px;border-radius:28px;background:linear-gradient(180deg,#182943,#0e1727);border:1px solid #395174;text-align:center;box-shadow:0 30px 70px rgba(0,0,0,.45);animation:pulse 1.2s ease infinite alternate}
@keyframes pulse{from{transform:scale(1)}to{transform:scale(1.03)}} .rank{display:grid;gap:10px;margin-top:18px}.rankRow{display:flex;justify-content:space-between;gap:12px;padding:12px 14px;border-radius:14px;background:#0a1425;border:1px solid var(--line)}
.small{font-size:12px;color:var(--muted)} a{color:#93c5fd;text-decoration:none}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <div class="title"><span>Dead Man's Draw</span> Online</div>
      <div class="sub">Hearthstone-inspirierte Fantasy-UI, Multiplayer, Chat, Invite-Link, Drag-Start-Feeling und vollständige Basis-Spezialkarten.</div>
    </div>
    <div class="badge">Node + Socket.IO • 2-4 Spieler</div>
  </div>

  <div class="topbar">
    <div class="panel pad">
      <div class="row"><input id="name" placeholder="Dein Name" maxlength="20"></div>
      <div class="row" style="margin-top:10px"><button class="btn" id="createBtn">Raum erstellen</button></div>
      <div class="row" style="margin-top:10px"><input id="roomCode" placeholder="Room Code"></div>
      <div class="row" style="margin-top:10px"><button class="btn secondary" id="joinBtn">Raum beitreten</button></div>
      <div class="notice" id="inviteBox">Erstelle einen Raum oder tritt einem bei.</div>
    </div>

    <div class="panel center">
      <div class="boardTop">
        <div class="stats">
          <div class="stat">Room: <b id="roomId">-</b></div>
          <div class="stat">Status: <b id="status">Lobby</b></div>
          <div class="stat">Deck: <b id="deckCount">0</b></div>
          <div class="stat">Discard: <b id="discardCount">0</b></div>
        </div>
        <div class="row">
          <button class="btn gold" id="startBtn">Spiel starten</button>
          <button class="btn" id="drawBtn">Karte ziehen</button>
          <button class="btn secondary" id="bankBtn">Banken</button>
        </div>
      </div>
      <div class="playZone">
        <div class="small">Play Area</div>
        <div class="playArea" id="playArea"></div>
        <div class="choices" id="choices"></div>
        <div class="notice" id="pendingInfo">Ziehe Karten, aber buste nicht.</div>
      </div>
    </div>

    <div class="panel pad side">
      <div class="sectionTitle">Chat</div>
      <div class="chatBox" id="chat"></div>
      <div class="row" style="margin-top:10px">
        <input id="chatInput" placeholder="Nachricht eingeben">
        <button class="btn secondary" id="sendChatBtn">Senden</button>
      </div>
      <div class="sectionTitle" style="margin-top:16px">Log</div>
      <div class="logBox" id="log"></div>
    </div>
  </div>

  <div class="grid">
    <div class="panel pad">
      <div class="sectionTitle">Spieler</div>
      <div class="players" id="players"></div>
    </div>
    <div></div>
    <div class="panel pad">
      <div class="sectionTitle">Regelhinweis</div>
      <div class="notice">Duplicate Suit in der Play Area = Bust. <b>Anchor</b> schützt Karten davor. <b>Key + Chest</b> gibt Bonuskarten aus dem Ablagestapel. <b>Kraken</b> zwingt zu 2 weiteren Karten.</div>
      <div class="notice peek" id="peekBox">Oracle Peek: -</div>
    </div>
  </div>
</div>

<div class="winScreen" id="winScreen">
  <div class="winCard">
    <div class="small">Spiel beendet</div>
    <h1 style="margin:8px 0 0">🏆 <span id="winnerName">-</span></h1>
    <div class="sub">mit <b id="winnerScore">0</b> Punkten</div>
    <div class="rank" id="rank"></div>
  </div>
</div>

<audio id="sDraw" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<audio id="sBank" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
let state = null;
const q = s => document.querySelector(s);
const cardIcon = {
  gold:"💰", sword:"⚔️", map:"🗺️", key:"🗝️", chest:"🧰",
  cannon:"💣", anchor:"⚓", hook:"🪝", oracle:"🔮", kraken:"🐙", mermaid:"🧜"
};
const artClass = {
  gold:'Treasure Vault', sword:'Mono Blade', map:'Ghost Chart', key:'Access Key', chest:'Vault Chest',
  cannon:'Rail Cannon', anchor:'Gravity Anchor', hook:'Cyber Hook', oracle:'Neon Oracle', kraken:'Deep Kraken', mermaid:'Chrome Mermaid'
};
let lastPlayAreaIds = [];
let lastAction = null;
const theme = ${JSON.stringify(THEME)};
const suitLabel = ${JSON.stringify(SUIT_LABEL)};

function cardHTML(card, extra = "") {
  return '<div class="card" data-cardid="'+card.id+'" '+extra+' style="background:'+theme[card.suit]+'">'+
    '<div class="cardTop"><span class="cardSuit">'+suitLabel[card.suit]+'</span><span class="cardValue">'+card.value+'</span></div>'+
    '<div class="cardArt">'+cardIcon[card.suit]+'</div>'+
    '<div class="cardBottom">'+artClass[card.suit]+'</div>'+
  '</div>';
}

function miniCard(card, count) {
  return '<div class="mini" title="'+suitLabel[card.suit]+' ('+count+')" style="background:'+theme[card.suit]+'">'+card.value+'</div>';
}

function bankStack(cards) {
  if (!cards || !cards.length) return '';
  return '<div style="display:flex;gap:6px;flex-wrap:wrap">' + cards.map((c, i) =>
    '<div class="mini" title="'+suitLabel[c.suit]+' '+c.value+'" style="background:'+theme[c.suit]+';opacity:'+(0.78 + (i / Math.max(cards.length,1))*0.22)+'">'+c.value+'</div>'
  ).join('') + '</div>';
}

function setInvite(id) {
  const url = window.location.origin + '/?room=' + id;
  q('#inviteBox').innerHTML = 'Einladungslink: <a href="'+url+'" target="_blank">'+url+'</a>';
}

function animateAreaChange(prevIds, nextIds) {
  const removed = prevIds.filter(id => !nextIds.includes(id));
  if (!removed.length) return;
  const nodes = [...document.querySelectorAll('#playArea .card')];
  nodes.forEach(node => {
    const id = node.dataset.cardid;
    if (!id || !removed.includes(id)) return;
    node.classList.add(lastAction === 'bank' ? 'banking' : 'sinking');
  });
}

function render() {
  if (!state) return;
  q('#roomId').textContent = state.id || '-';
  q('#status').textContent = state.state === 'lobby' ? 'Lobby' : state.state === 'live' ? 'Läuft' : 'Beendet';
  q('#deckCount').textContent = state.deckCount;
  q('#discardCount').textContent = state.discardCount;
  if (state.id) setInvite(state.id);

  q('#players').innerHTML = state.players.map((p, idx) => {
    const allBanks = Object.entries(p.bank)
      .filter(([, cards]) => cards && cards.length)
      .map(([suit, cards]) => '<div style="margin-top:8px"><div class="small" style="margin-bottom:4px">'+suitLabel[suit]+' × '+cards.length+'</div>'+bankStack(cards)+'</div>')
      .join('');

    return '<div class="player '+(idx===state.turn && state.state==='live' ? 'active' : '')+'">'+
      '<div class="playerHead"><img class="avatar" src="'+p.avatar+'"><div><div class="name">'+(idx===state.turn&&state.state==='live'?'👉 ':'')+p.name+'</div><div class="small">'+(p.connected?'Online':'Offline')+' • '+p.bankTotalCards+' Karten in Bank</div></div></div>'+
      '<div style="margin-top:10px" class="score">'+p.score+' Punkte</div>'+
      '<div class="bank">'+Object.values(p.bankTop).filter(Boolean).map(c => miniCard(c, p.bankCounts[c.suit] || 1)).join('')+'</div>'+
      '<div style="margin-top:10px">'+allBanks+'</div>'+
    '</div>';
  }).join('');

  q('#playArea').innerHTML = state.playArea.map(c => cardHTML(c)).join('');
  animateAreaChange(lastPlayAreaIds, state.playArea.map(c => c.id));
  lastPlayAreaIds = state.playArea.map(c => c.id);
  q('#chat').innerHTML = state.chat.map(m => '<p class="chatMsg"><b>'+m.name+':</b> '+m.text+'</p>').join('');
  q('#log').innerHTML = state.log.map(m => '<p class="logMsg">'+m+'</p>').join('');
  q('#chat').scrollTop = q('#chat').scrollHeight;
  q('#log').scrollTop = q('#log').scrollHeight;

  let pendingText = 'Ziehe Karten, aber buste nicht.';
  q('#peekBox').textContent = 'Oracle Peek: -';
  q('#choices').innerHTML = '';
  if (state.pending) {
    if (state.pending.type === 'oraclePeek' && state.pending.peek) {
      q('#peekBox').textContent = 'Oracle Peek: ' + suitLabel[state.pending.peek.suit] + ' ' + state.pending.peek.value;
      pendingText = 'Oracle zeigt die nächste Karte.';
    }
    if (state.pending.type === 'kraken') pendingText = 'Kraken aktiv: noch ' + state.pending.remaining + ' Karte(n) hinzufügen.';
    if (state.pending.type === 'mapChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 Karte aus dem Ablagestapel.' : 'Map hat aktuell keine Auswahl.';
      q('#choices').innerHTML = '<div class="choiceTitle">Map-Auswahl</div><div class="choiceGrid">' +
        state.pending.options.map(c => cardHTML(c, 'data-action="map" data-card="'+c.id+'"')).join('') + '</div>';
    }
    if (state.pending.type === 'hookChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 eigene Bank-Karte zum erneuten Ausspielen.' : 'Hook hat keine gültige Karte.';
      q('#choices').innerHTML = '<div class="choiceTitle">Hook-Auswahl</div><div class="choiceGrid">' +
        state.pending.options.map(c => cardHTML(c, 'data-action="hook" data-card="'+c.id+'"')).join('') + '</div>';
    }
    if (state.pending.type === 'cannonChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 gegnerische Karte zum Abwerfen.' : 'Cannon findet keine gegnerische Karte.';
      q('#choices').innerHTML = '<div class="choiceTitle">Cannon-Ziel</div><div class="choiceGrid">' +
        state.pending.options.map(o => cardHTML(o.card, 'data-action="cannon" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"') ).join('') + '</div>';
    }
    if (state.pending.type === 'swordChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 fremde Kartenart, die du noch nicht besitzt.' : 'Sword hat kein gültiges Ziel.';
      q('#choices').innerHTML = '<div class="choiceTitle">Sword-Ziel</div><div class="choiceGrid">' +
        state.pending.options.map(o => cardHTML(o.card, 'data-action="sword" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"') ).join('') + '</div>';
    }
  }
  q('#pendingInfo').innerHTML = pendingText;

  const isMyTurn = state.players[state.turn] && state.players[state.turn].id === state.you;
  q('#startBtn').disabled = !(state.hostSocketId === state.you && state.state === 'lobby' && state.players.length >= 2);
  q('#drawBtn').disabled = !(isMyTurn && state.state === 'live' && (!state.pending || !state.pending.required || state.pending.type === 'kraken'));
  q('#bankBtn').disabled = !(isMyTurn && state.state === 'live' && !state.pending?.required && state.playArea.length);

  if (state.state === 'ended' && state.winner) {
    q('#winScreen').classList.add('show');
    q('#winnerName').textContent = state.winner.name;
    q('#winnerScore').textContent = state.winner.score;
    q('#rank').innerHTML = state.winnerTable.map((r, i) => '<div class="rankRow"><span>#'+(i+1)+' '+r.name+'</span><b>'+r.score+' Punkte</b></div>').join('');
  }
}

function getName() { return q('#name').value.trim() || 'Pirate'; }
q('#createBtn').onclick = () => socket.emit('createRoom', { name: getName() });
q('#joinBtn').onclick = () => socket.emit('joinRoom', { roomId: q('#roomCode').value.trim().toUpperCase(), name: getName() });
q('#startBtn').onclick = () => socket.emit('startGame');
q('#drawBtn').onclick = () => { lastAction = 'draw'; q('#sDraw').play().catch(()=>{}); socket.emit('drawCard'); };
q('#bankBtn').onclick = () => { lastAction = 'bank'; q('#sBank').play().catch(()=>{}); const cards = [...document.querySelectorAll('#playArea .card')]; cards.forEach((c,i)=>setTimeout(()=>c.classList.add('banking'), i*60)); setTimeout(()=>socket.emit('bankCards'), 320); };
q('#sendChatBtn').onclick = () => { const text = q('#chatInput').value.trim(); if (!text) return; socket.emit('chat', { text }); q('#chatInput').value=''; };
q('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') q('#sendChatBtn').click(); });
document.addEventListener('click', e => {
  const card = e.target.closest('.card[data-action]');
  if (!card) return;
  const action = card.dataset.action;
  if (action === 'map') socket.emit('chooseMap', { cardId: card.dataset.card });
  if (action === 'hook') socket.emit('chooseHook', { cardId: card.dataset.card });
  if (action === 'cannon') socket.emit('chooseCannon', { ownerId: card.dataset.owner, suit: card.dataset.suit });
  if (action === 'sword') socket.emit('chooseSword', { ownerId: card.dataset.owner, suit: card.dataset.suit });
});

socket.on('state', s => {
  const prev = state ? state.playArea.map(c => c.id) : [];
  const next = s.playArea.map(c => c.id);
  if (state && prev.length > next.length && lastAction !== 'bank') lastAction = 'sink';
  state = s;
  render();
  if (!next.length && prev.length && lastAction === 'sink') {
    q('#pendingInfo').innerHTML = '<span class="danger">💥 Karten wurden versenkt.</span>';
    setTimeout(()=>{ if (state) render(); }, 900);
  }
  if (!next.length && prev.length && lastAction === 'bank') {
    q('#pendingInfo').innerHTML = '<span class="ok">✅ Karten wurden gebankt.</span>';
    setTimeout(()=>{ if (state) render(); }, 900);
  }
});
socket.on('errorMessage', msg => alert(msg));
const params = new URLSearchParams(location.search);
const roomFromUrl = params.get('room');
if (roomFromUrl) q('#roomCode').value = roomFromUrl.toUpperCase();
</script>
</body>
</html>`);
});

io.on("connection", socket => {
  socket.on("createRoom", ({ name }) => {
    const roomId = createRoom(name);
    const room = rooms[roomId];
    room.hostSocketId = socket.id;
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(roomId);
    addLog(room, `🏴‍☠️ ${name || "Pirate"} hat den Raum erstellt.`);
    emitRoom(roomId);
  });

  socket.on("joinRoom", ({ roomId, name }) => {
    const room = rooms[(roomId || "").toUpperCase()];
    if (!room) return socket.emit("errorMessage", "Raum nicht gefunden.");
    if (room.players.length >= MAX_PLAYERS) return socket.emit("errorMessage", "Raum ist voll.");
    if (room.state !== "lobby") return socket.emit("errorMessage", "Spiel läuft bereits.");
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(room.id);
    addLog(room, `⚓ ${name || "Pirate"} ist beigetreten.`);
    emitRoom(room.id);
  });

  function findRoomBySocket() {
    return Object.values(rooms).find(r => r.players.some(p => p.id === socket.id));
  }

  socket.on("startGame", () => {
    const room = findRoomBySocket();
    if (!room) return;
    if (room.hostSocketId !== socket.id) return socket.emit("errorMessage", "Nur der Host kann starten.");
    if (room.players.length < 2) return socket.emit("errorMessage", "Mindestens 2 Spieler nötig.");
    room.state = "live";
    addLog(room, "🃏 Das Spiel beginnt.");
    emitRoom(room.id);
  });

  socket.on("drawCard", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending && room.pending.required && room.pending.type !== "kraken") return;
    if (!room.deck.length) return;

    const card = room.deck.pop();
    room.playArea.push(card);
    addLog(room, `${card.value} ${SUIT_LABEL[card.suit]} für ${player.name}.`);
    applyCardEffect(room, player, card);
    afterCardResolved(room, player);
    endGameIfNeeded(room);
    emitRoom(room.id);
  });

  socket.on("chooseMap", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "mapChoice") return;

    const choice = room.pending.options.find(c => c.id === cardId);
    room.pending = null;
    if (choice) {
      const idx = room.discard.findIndex(c => c.id === choice.id);
      if (idx >= 0) room.discard.splice(idx, 1);
      room.playArea.push(choice);
      addLog(room, `🗺️ ${player.name} spielt ${choice.value} ${SUIT_LABEL[choice.suit]} aus dem Ablagestapel.`);
      applyCardEffect(room, player, choice);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseHook", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "hookChoice") return;

    let chosen = null;
    for (const suit of Object.keys(player.bank)) {
      const idx = player.bank[suit].findIndex(c => c.id === cardId);
      if (idx >= 0) {
        chosen = player.bank[suit].splice(idx, 1)[0];
        break;
      }
    }
    room.pending = null;
    if (chosen) {
      room.playArea.push(chosen);
      addLog(room, `🪝 ${player.name} spielt ${chosen.value} ${SUIT_LABEL[chosen.suit]} erneut aus.`);
      applyCardEffect(room, player, chosen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseCannon", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "cannonChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const removed = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (removed) {
      room.discard.push(removed);
      addLog(room, `💣 ${player.name} wirft ${removed.value} ${SUIT_LABEL[removed.suit]} von ${victim.name} ab.`);
    }
    emitRoom(room.id);
  });

  socket.on("chooseSword", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "swordChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const stolen = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (stolen) {
      room.playArea.push(stolen);
      addLog(room, `⚔️ ${player.name} stiehlt ${stolen.value} ${SUIT_LABEL[stolen.suit]} von ${victim.name}.`);
      applyCardEffect(room, player, stolen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("bankCards", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (!canBank(room)) return socket.emit("errorMessage", "Du kannst gerade nicht banken.");
    bankCurrentTurn(room, player);
    emitRoom(room.id);
  });

  socket.on("chat", ({ text }) => {
    const room = findRoomBySocket();
    const player = room && ensurePlayer(room, socket.id);
    if (!room || !player) return;
    room.chat.push({ name: player.name, text: String(text || "").slice(0, 140) });
    emitRoom(room.id);
  });

  socket.on("disconnect", () => {
    const room = findRoomBySocket();
    if (!room) return;
    const p = ensurePlayer(room, socket.id);
    if (p) p.connected = false;
    addLog(room, `📴 ${p?.name || "Ein Spieler"} hat die Verbindung verloren.`);
    emitRoom(room.id);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
